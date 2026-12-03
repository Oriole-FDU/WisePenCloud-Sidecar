import { Room } from '../../yjs/types';
import {
  NoteBlockContent,
  NoteInline,
  NoteTableContent,
} from '../../note/model/note-content-types';
import { NoteBlock } from '../read/note-read-model';
import { emptyNoteBlockContent } from '../patch/patch-content-codec';
import {
  appendEmptyChildBlock,
  appendEmptyRootBlock,
  findBlockLocation,
  getAiContentStore,
  insertEmptyBlock,
} from '../patch/note-ydoc-ai-suggestion-writer';
import { readNoteBlocks } from '../read/note-ydoc-reader';
import { isRecord, jsonEqual } from '../utils';
import { getReadableVersion } from '../../yjs';
import { createDeterministicBlockId } from '../yjs-ids';
import { NoteBlockDraft, NoteMarkdownParseError, parseNoteMarkdown } from '../../note/markdown/note-markdown-parser';

// 替换文本操作
export interface ReplaceTextEdit {
  kind: 'replaceText';
  blockId: string; // 要修改的已有块
  oldText: string; // 必须在块内唯一出现的原文字
  newText: string; // 替换后的文字
}

// 替换表内单元格文本操作
export interface ReplaceTableCellTextEdit {
  kind: 'replaceTableCellText';
  blockId: string; // 表格块 ID
  row: number; // 从 0 开始的行号
  column: number; // 从 0 开始的列号
  oldText: string; // 必须在单元格内唯一出现的原文字
  newText: string;
}

// 删除块操作
export interface DeleteBlockEdit {
  kind: 'deleteBlock';
  blockId: string;
}

// 插入操作
export interface InsertMarkdownEdit {
  kind: 'insertBefore' | 'insertAfter';
  anchorBlockId: string;
  markdown: string;
}

// 添加 Markdown 操作（将 Markdown 转成多个新块，并放到锚点前后）
export interface AppendMarkdownEdit {
  kind: 'append';
  markdown: string;
}

// 初始化空 Note （供 write_note 使用）
export interface InitializeMarkdownEdit {
  kind: 'initialize';
  markdown: string;
}

// 联合类型和请求
export type NoteSemanticEdit =
  | ReplaceTextEdit
  | ReplaceTableCellTextEdit
  | DeleteBlockEdit
  | InsertMarkdownEdit
  | AppendMarkdownEdit
  | InitializeMarkdownEdit;

export interface NoteSemanticEditRequest {
  version: string; // read_note 或 grep_note 返回的 Note 版本
  edits: NoteSemanticEdit[]; // 作为一个整体预检和写入的编辑列表
}

// 冲突原因
export type NoteSemanticEditConflictReason =
  | 'block_missing' // 目标块不存在
  | 'unsupported_block' // 目标块类型不支持当前操作
  | 'structure_not_lossless' // reader 不能无损理解块结构，拒绝局部重写
  | 'text_not_found' // oldText 不存在
  | 'text_not_unique' // oldText 出现多次
  | 'ambiguous_rich_text' // 可见文字唯一，但跨越了多个样式或链接叶子，不能确定格式继承
  | 'table_cell_missing' // 指定行列不存在
  | 'anchor_missing' // 插入锚点不存在
  | 'invalid_markdown' // Markdown 无法安全转换
  | 'insert_conflict' // 要插入的新块 ID 已经存在，但类型或内容不一致
  | 'note_not_empty'; // initialize 被用于非空 Note

export interface NoteSemanticEditResponse {
  resourceId: string;
  requestedVersion: string; // 调用方读取到的版本
  currentVersion: string; // 实际执行前的最新版本
  resultVersion: string; // 执行后的版本
  modified: boolean; // 请求版本是否已经落后
  status: 'proposed' | 'unchanged' | 'conflict'; // proposed：产生新建议；unchanged：已经存在相同建议；conflict：预检失败，未写入
  conflict?: {
    editIndex: number; // 第几条操作失败
    blockId?: string;
    reason: NoteSemanticEditConflictReason;
    message?: string;
  };
  impact: { // 本次请求实际产生的变化摘要
    blocksChanged: number; // 最终变化数量
    blocksDeleted: number; // 最终删除数量
    textReplacements: number; // 最终替换数量
    tableCellsChanged: number; // 最终单元格变化
    blocksInserted: number; // 最终新插入数量
    structureChanged: boolean; // 是否有结构变化
  };
}

// 内部结果类型
interface TextReplacementResult {
  // 文本替换要么返回新内容，要么返回冲突原因
  content?: NoteInline[];
  reason?: Extract<
    NoteSemanticEditConflictReason,
    'text_not_found' | 'text_not_unique' | 'ambiguous_rich_text'
  >;
}

// 已经完成预检、但还没有写入 Y.Doc 的新块
interface PlannedInsert {
  blockId: string;
  block: NoteBlockDraft; // 解析后的块
  kind: 'insertBefore' | 'insertAfter' | 'append' | 'initialize' | 'child'; // 插入方式
  anchorBlockId?: string; // 可选锚点
  parentBlockId?: string; // 子块所属的父块
  unchanged: boolean; // 是否已经存在完全相同的新块
}

const UNSUPPORTED_AI_DIFF_BLOCKS = new Set(['image', 'divider', 'audio', 'video', 'file']);

// 递归检查 Markdown 块树中是否包含前端暂不支持接受或拒绝的 atomic AI Diff
function validateAiSuggestibleBlocks(blocks: readonly NoteBlockDraft[]): void {
  for (const block of blocks) {
    if (UNSUPPORTED_AI_DIFF_BLOCKS.has(block.type)) {
      throw new NoteMarkdownParseError(
        `${block.type} 暂不支持 AI 建议，需等待前端 atomic AI Diff 支持`,
      );
    }
    validateAiSuggestibleBlocks(block.children);
  }
}

// 检是不是具有可编辑的表格结构
function isTableContent(value: unknown): value is NoteTableContent {
  return isRecord(value) && value.type === 'tableContent' && Array.isArray(value.rows);
}

// 检查是不是具有可编辑的内容
function isEditableContent(value: unknown): value is NoteBlockContent {
  return typeof value === 'string' || Array.isArray(value) || isTableContent(value);
}

// 为已有块建立 ID 索引，同时记录每个块的父块
function indexBlocks(
  blocks: NoteBlock[],
  blockById: Map<string, NoteBlock>,
  parentBlockIdById: Map<string, string | undefined>,
  parentBlockId?: string,
): void {
  for (const block of blocks) {
    blockById.set(block.id, block);
    parentBlockIdById.set(block.id, parentBlockId);
    indexBlocks(block.children, blockById, parentBlockIdById, block.id);
  }
}

// 提取连续可见文字
function inlinePlainText(items: NoteInline[]): string {
  return items.map((item) => {
    if (item.type === 'text') return item.text;
    if (item.type === 'link') return inlinePlainText(item.content);
    return item.props.expression;
  }).join('');
}

// 统计不重叠的精确匹配次数
function countOccurrences(value: string, search: string): number {
  let count = 0; // 匹配次数
  let offset = 0; // 下一次搜索起点
  while (offset <= value.length - search.length) {
    const index = value.indexOf(search, offset);
    if (index < 0) break;
    count += 1;
    offset = index + search.length;
  }
  return count;
}

// 统计 oldText 是否完整落在一个文本叶子内
function countInlineLeafMatches(items: NoteInline[], oldText: string): number {
  return items.reduce((count, item) => {
    if (item.type === 'text') return count + countOccurrences(item.text, oldText);
    if (item.type === 'link') return count + countInlineLeafMatches(item.content, oldText);
    return count;
  }, 0);
}

// 替换文本叶子
// 不处理跨叶子替换以避免风险
function replaceInlineLeaf(items: NoteInline[], oldText: string, newText: string): NoteInline[] {
  const replaceTextItem = (item: Extract<NoteInline, { type: 'text' }>) => {
    const index = item.text.indexOf(oldText);
    if (index < 0) return { ...item, styles: { ...item.styles } }; // 当前节点没有目标文字
    return { // 构造替换后的文字节点
      ...item,
      text: `${item.text.slice(0, index)}${newText}${item.text.slice(index + oldText.length)}`, // 计算新文字
      styles: { ...item.styles },
    };
  };
  return items.map((item) => {
    if (item.type === 'inlineMath') return { ...item, props: { ...item.props } }; // 公式不是普通文字替换的目标，所以保持不变
    if (item.type === 'link') {
      return { ...item, content: item.content.map((text) => replaceTextItem(text)) }; // 先复制链接自身再 replaceTextItem，修改链接显示文字时，不会丢失链接地址
    }
    return replaceTextItem(item); // 既不是公式，也不是链接，只能是 text，直接使用 replaceTextItem
  });
}

// 在一个 inline 叶子内执行唯一文本替换的事先检查
function replaceUniqueInlineText(
  items: NoteInline[],
  oldText: string,
  newText: string,
): TextReplacementResult {
  const visibleText = inlinePlainText(items); // 得到用户肉眼看到的连续文字
  const visibleMatches = countOccurrences(visibleText, oldText); // 统计可见文字中出现几次
  if (visibleMatches === 0) return { reason: 'text_not_found' }; // 没出现，返回 text_not_found
  if (visibleMatches > 1) return { reason: 'text_not_unique' }; // 出现多次返回 text_not_unique

  const leafMatches = countInlineLeafMatches(items, oldText); // 这个唯一匹配是否完整落在单个样式叶子中
  if (leafMatches === 1) {
    return { content: replaceInlineLeaf(items, oldText, newText) }; // 安全替换，并继承该叶子的格式
  }
  return { reason: 'ambiguous_rich_text' }; // 否则返回 ambiguous_rich_text （跨越样式或链接边界）
}

function getSourceContent(
  block: NoteBlock,
  staged: Map<string, NoteBlockContent>,
): NoteBlockContent | undefined {
  // 同一批次已经修改过这个块，则继续编辑批次中的最新结果
  if (staged.has(block.id)) return staged.get(block.id);
  // 否则，如果已经有 AI 建议，则继续编辑建议内容
  if (isEditableContent(block.aiContent)) return block.aiContent;
  // 最后才从用户正文开始
  return block.content;
}

function conflictResponse(
  room: Room,
  request: NoteSemanticEditRequest,
  currentVersion: string,
  editIndex: number,
  blockId: string | undefined,
  reason: NoteSemanticEditConflictReason,
  message?: string,
): NoteSemanticEditResponse {
  // 预检冲突时不写 Y.Doc，因此结果版本和影响数量都保持不变
  return {
    resourceId: room.resourceId,
    requestedVersion: request.version,
    currentVersion,
    resultVersion: currentVersion,
    modified: request.version !== currentVersion,
    status: 'conflict',
    conflict: {
      editIndex,
      ...(blockId ? { blockId } : {}),
      reason,
      ...(message ? { message } : {}),
    },
    impact: {
      blocksChanged: 0,
      blocksDeleted: 0,
      textReplacements: 0,
      tableCellsChanged: 0,
      blocksInserted: 0,
      structureChanged: false,
    },
  };
}

/**
 * 接收 LLM 的高层编辑意图，先在内存中全部验证，再统一写进现有 AI 建议层
 */
export function applySemanticEditsToActiveRoom(
  room: Room,
  request: NoteSemanticEditRequest,
  userId: string,
): NoteSemanticEditResponse {
  // 获取执行前最新版本
  const currentVersion = getReadableVersion(room.yDoc);
  
  // 读取当前正文和 AI 建议，并建立块 ID / 父块索引
  const snapshotBlocks = readNoteBlocks(room.yDoc, true);
  // 块 ID 索引
  const blockById = new Map<string, NoteBlock>();
  // 父块关系索引
  const parentBlockIdById = new Map<string, string | undefined>();
  indexBlocks(snapshotBlocks, blockById, parentBlockIdById);
  // 把索引中的全部块重新取成数组
  const blocks = [...blockById.values()];
  
  // 获取现有的 AI 块存储
  const store = getAiContentStore(room.yDoc);

  const staged = new Map<string, NoteBlockContent>(); // 尚未写入的已有块建议
  const plannedInserts: PlannedInsert[] = []; // 尚未写入的新块计划

  // 把请求版本和全部编辑序列化成稳定输入，用于生成确定性块 ID
  // 同一次请求重试 → 相同 ID
  const requestFingerprint = JSON.stringify({ version: request.version, edits: request.edits });

  // 记录删除、文字替换和表格单元格替换
  let blocksDeleted = 0;
  let textReplacements = 0;
  let tableCellsChanged = 0;

  // 预检 Markdown 插入
  for (let editIndex = 0; editIndex < request.edits.length; editIndex += 1) { // 按请求顺序处理每条编辑
    const edit = request.edits[editIndex];

    if ( // 先处理所有会创建新块的 Markdown 操作
      edit.kind === 'insertBefore'
      || edit.kind === 'insertAfter'
      || edit.kind === 'append'
      || edit.kind === 'initialize'
    ) {
      const anchorBlockId = 'anchorBlockId' in edit ? edit.anchorBlockId : undefined;
      if (anchorBlockId && !blockById.has(anchorBlockId)) { // before/after 必须命中已有锚点
        return conflictResponse(room, request, currentVersion, editIndex, anchorBlockId, 'anchor_missing');  // 锚点不存在时返回 `anchor_missing`
      }
      
      let parsedBlocks: NoteBlockDraft[];
      try { // 把一段 Markdown 一次性解析成一个或多个块
        parsedBlocks = parseNoteMarkdown(edit.markdown);
        validateAiSuggestibleBlocks(parsedBlocks);
      } catch (error) {
        // 如果解析失败，提取可读错误消息，并返回 `invalid_markdown`
        const message = error instanceof NoteMarkdownParseError ? error.message : 'Markdown 解析失败';
        return conflictResponse(room, request, currentVersion, editIndex, anchorBlockId, 'invalid_markdown', message);
      }

      const plannedStart = plannedInserts.length;
      // initialize 的块 ID 不包含版本，使 write_note 在首次响应丢失后仍能安全重试
      // 普通 append 则包含读取版本，同一内容在用户重新读取后可以被有意再次追加
      const operationFingerprint = edit.kind === 'initialize' ? JSON.stringify({ kind: edit.kind, markdown: edit.markdown }) : requestFingerprint;
      // 确定根级新块应处于哪个父层级
      const rootParentBlockId = anchorBlockId ? parentBlockIdById.get(anchorBlockId) : undefined;
      
      // 保存递归规划中的冲突
      let insertConflict: NoteSemanticEditResponse | undefined;

      // 递归规划一棵新块树
      const planBlock = (
        parsedBlock: NoteBlockDraft,
        path: number[],
        kind: PlannedInsert['kind'],
        parentBlockId?: string,
      ): void => {
        // 已有冲突就停止继续规划
        if (insertConflict) return;

        // 创建确定性 ID
        const blockId = createDeterministicBlockId(room.resourceId, operationFingerprint, `${editIndex}:${path.join('.')}`,);

        // 检查是否是重试（确定性块 ID 是否已经存在）
        const existing = findBlockLocation(room.yDoc, blockId);

        const unchanged = existing !== undefined // 块 ID、类型、建议内容、父子关系都相同，说明是安全重试
          && blockById.has(blockId)
          && parentBlockIdById.get(blockId) === parentBlockId
          && existing.block.nodeName === parsedBlock.type
          && store.has(blockId)
          && jsonEqual(store.get(blockId), parsedBlock.content);
        if (existing && !unchanged) {
          insertConflict = conflictResponse(room, request, currentVersion, editIndex, blockId, 'insert_conflict', ); // 同一个确定性 ID 对应了不一致状态，不能覆盖，返回 insert_conflict
          return;
        }
        plannedInserts.push({
          blockId, block: parsedBlock, kind,
          ...(kind === 'insertBefore' || kind === 'insertAfter' ? { anchorBlockId } : {}),
          ...(parentBlockId ? { parentBlockId } : {}),
          unchanged,
        }); // 把结果加入 plannedInserts
        // 递归规划子块
        parsedBlock.children.forEach((child, childIndex) =>
          planBlock(child, [...path, childIndex], 'child', blockId));
      };

      // 规划所有根块
      parsedBlocks.forEach((block, blockIndex) =>
        planBlock(block, [blockIndex], edit.kind, rootParentBlockId));
      if (insertConflict) return insertConflict;

      if (edit.kind === 'initialize' && blocks.length > 0) { // initialize 原则上只允许空 Note
        const initializeBlocks = plannedInserts.slice(plannedStart);

        // Note 非空时进一步判断是否只是重试
        const expectedIds = new Set(initializeBlocks.map((insert) => insert.blockId));
        const exactRetry = request.edits.length === 1
          && blocks.length === initializeBlocks.length
          && blocks.every((block) => expectedIds.has(block.id))
          && initializeBlocks.every((insert) => insert.unchanged);
        if (!exactRetry) {
          return conflictResponse(room, request, currentVersion, editIndex, undefined, 'note_not_empty'); // 不满足时返回 note_not_empty
        }
      }
      continue;
    }

    // 预检已有块和删除
    if (!('blockId' in edit)) throw new Error(`未处理的语义编辑类型: ${edit.kind}`);
    const block = blockById.get(edit.blockId);

    if (!block) { // 目标块已经不存在
      return conflictResponse(room, request, currentVersion, editIndex, edit.blockId, 'block_missing');
    }

    // 除删除外，其他局部内容编辑只允许 full 块
    if (edit.kind !== 'deleteBlock' && (block.readMetadata?.fidelity ?? 'full') !== 'full') {
      // reader 没有完整理解原结构时，不能用降级后的内容覆盖它
      return conflictResponse(room, request, currentVersion, editIndex, edit.blockId, 'structure_not_lossless', ); // 返回 structure_not_lossless
    }
    if (edit.kind === 'deleteBlock') {
      // 删除是空内容建议，不会直接删除用户正文
      const emptyContent = emptyNoteBlockContent(block.type);
      if (emptyContent === null) {
        return conflictResponse(room, request, currentVersion, editIndex, edit.blockId, 'unsupported_block', ); // 返回 unsupported_block
      }
      staged.set(edit.blockId, emptyContent); // 暂存删除建议，并处理下一条编辑
      blocksDeleted += 1;
      continue;
    }

    // 普通文字替换
    const source = getSourceContent(block, staged);
    if (edit.kind === 'replaceText') { // 普通文字替换只接受 inline 内容
      if (!Array.isArray(source)) {
        return conflictResponse(room, request, currentVersion, editIndex, edit.blockId, 'unsupported_block', ); // 如果是表格或字符串块，返回 unsupported_block
      }
      // 检查唯一性、叶子边界并构造新内容
      const replacement = replaceUniqueInlineText(source, edit.oldText, edit.newText);

      if (!replacement.content) { // 如果本次在当前建议内容中找不到原文字
        // 从原始正文再计算一次
        const baseReplacement = !staged.has(edit.blockId) && Array.isArray(block.content)
          ? replaceUniqueInlineText(block.content, edit.oldText, edit.newText)
          : undefined;
        // 如果从正文做一次替换得到的结果与当前建议内容完全相同，说明上次已经成功，本次直接 `continue`
        if (baseReplacement?.content && jsonEqual(baseReplacement.content, source)) continue;
        return conflictResponse(room, request, currentVersion, editIndex, edit.blockId, replacement.reason ?? 'text_not_found', ); // 返回真实冲突原因
      }

      // 把新内容写入 staged
      staged.set(edit.blockId, replacement.content);
      textReplacements += 1;
      continue;
    }

    // 表格单元格替换
    if (!isTableContent(source)) {
      return conflictResponse(room, request, currentVersion, editIndex, edit.blockId, 'unsupported_block', ); // 如果当前内容不是表格，返回 unsupported_block
    }
    const cell = source.rows[edit.row]?.cells[edit.column]; // 读取目标单元格
    if (!cell) {
      return conflictResponse(room, request, currentVersion, editIndex, edit.blockId, 'table_cell_missing', ); // 如果不存在目标单元格，返回 table_cell_missing
    }

    // 在单元格 inline 内容中检查唯一性、叶子边界并构造新内容
    const replacement = replaceUniqueInlineText(cell.content, edit.oldText, edit.newText);

    if (!replacement.content) {  // 如果本次在当前建议内容中找不到原文字
      // 从原始正文再计算一次
      const baseTable = !staged.has(edit.blockId) && isTableContent(block.content)
        ? block.content
        : undefined;
      const baseCell = baseTable?.rows[edit.row]?.cells[edit.column];
      const baseReplacement = baseCell
        ? replaceUniqueInlineText(baseCell.content, edit.oldText, edit.newText)
        : undefined;
      if (baseReplacement?.content) {
        const expected = structuredClone(baseTable!);
        expected.rows[edit.row].cells[edit.column].content = baseReplacement.content;
        if (jsonEqual(expected, source)) continue;
      }
      return conflictResponse(room, request, currentVersion, editIndex, edit.blockId, replacement.reason ?? 'text_not_found', ); // 返回真实冲突原因
    }
    // 深拷贝整张表
    const nextTable = structuredClone(source);
    nextTable.rows[edit.row].cells[edit.column].content = replacement.content; // 只改变目标单元格正文
    // 把新表格写入 staged
    staged.set(edit.blockId, nextTable);
    tableCellsChanged += 1;
  }

  // 只保留与当前 store 不同的已有块建议，如果 store 已经拥有完全相同的内容，就不重复写入。
  const changes = [...staged.entries()].filter(([blockId, content]) =>
    !store.has(blockId) || !jsonEqual(store.get(blockId), content));
  const inserts = plannedInserts.filter((insert) => !insert.unchanged);

  // 统一写入
  if (changes.length > 0 || inserts.length > 0) {
    // 将全部写入合并为一次 Yjs transaction
    room.yDoc.transact(() => {

      changes.forEach(([blockId, content]) => store.set(blockId, content)); // 先更新已有块的建议内容

      const lastAfterBlockByAnchor = new Map<string, string>(); // 记录同一原始锚点后面最后插入的新块

      for (const insert of plannedInserts) {
        if (insert.unchanged) {
          if (insert.kind === 'insertAfter' && insert.anchorBlockId) { 
            // 如果它是 insertAfter，仍然更新 lastAfterBlockByAnchor，这样同一批次后面的新块能接在正确位置
            lastAfterBlockByAnchor.set(insert.anchorBlockId, insert.blockId);
          }
          continue; // 已经存在的块不重复插入
        }

        if (insert.kind === 'append' || insert.kind === 'initialize') {
          // append 和 initialize 在根级末尾创建空占位块
          appendEmptyRootBlock(
            room.yDoc,
            insert.blockId,
            insert.block.type,
            insert.block.attrs,
          );
        } else if (insert.kind === 'child') {
          // 实际写入子块
          const inserted = appendEmptyChildBlock(
            room.yDoc,
            insert.parentBlockId!,
            insert.blockId,
            insert.block.type,
            insert.block.attrs,
          );
          if (!inserted) throw new Error(`预检后的父块消失: ${insert.parentBlockId}`); // 如果预检后父块意外消失，抛出内部错误
        } else {
          // 取得原始锚点
          const originalAnchorId = insert.anchorBlockId!;
          const effectiveAnchorId = insert.kind === 'insertAfter'
            ? (lastAfterBlockByAnchor.get(originalAnchorId) ?? originalAnchorId)
            : originalAnchorId; // 对于 insertBefore，始终使用原始锚点；对于 insertAfter，则使用最近插入块（如有）
          const anchor = findBlockLocation(room.yDoc, effectiveAnchorId);
          if (!anchor) throw new Error(`预检后的插入锚点消失: ${effectiveAnchorId}`); // 如果预检后锚点意外消失，抛出内部错误
          // 创建新占位块
          insertEmptyBlock(
            room.yDoc,
            anchor,
            insert.kind === 'insertBefore' ? 'before' : 'after',
            insert.blockId,
            insert.block.type,
            insert.block.attrs,
          );
          if (insert.kind === 'insertAfter') {
            // 更新 lastAfterBlockByAnchor
            lastAfterBlockByAnchor.set(originalAnchorId, insert.blockId);
          }
        }
        store.set(insert.blockId, insert.block.content); // 空占位块的真实建议内容仍存入现有 store
      }
    }, { operationType: 'AI_DIFF', source: 'ai-note-semantic', userId });
  }
  const resultVersion = getReadableVersion(room.yDoc); // 写入后重新计算 Note 版本

  // 构造成功响应
  return {
    resourceId: room.resourceId,
    requestedVersion: request.version,
    currentVersion,
    resultVersion,
    modified: request.version !== currentVersion,
    status: changes.length > 0 || inserts.length > 0 ? 'proposed' : 'unchanged',
    impact: {
      blocksChanged: changes.length,
      blocksDeleted,
      textReplacements,
      tableCellsChanged,
      blocksInserted: inserts.length,
      structureChanged: inserts.length > 0,
    },
  };
}
