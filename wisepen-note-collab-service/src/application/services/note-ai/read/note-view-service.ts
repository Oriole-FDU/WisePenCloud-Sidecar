import {
  NoteBlockContent,
  NoteInline,
  NoteTableContent,
} from '../../note/model/note-content-types';
import { Note, NoteBlock } from './note-read-model';
import { isRecord } from '../utils';
import { renderNoteBlockMarkdown } from './note-markdown-codec';

// 视图模式
// text：普通 Markdown 块列表；outline：只返回标题；rich：除了 Markdown，还返回内部已知结构
export type NoteViewDetail = 'text' | 'outline' | 'rich';

export interface NoteViewRequest {
  detail?: NoteViewDetail; // 读取模式，可选；没有传时默认 text

  blockIds?: string[]; // 指定读取的块，返回顺序按文档顺序而非数组顺序

  aroundBlockId?: string; // 读取目标块附近的连续上下文
  before?: number; // aroundBlockId 前返回多少个块
  after?: number; // aroundBlockId 后返回多少个块

  maxBlocks?: number; // 最多返回多少个块
}

// 理解完整度
// full：当前 Note IR 能完整表达；partial：读到了可见内容，但部分内部节点无法表达；opaque：块类型本身无法理解
type NoteBlockViewFidelity = 'full' | 'partial' | 'opaque';

export interface NoteBlockView {
  id: string; // 笔记中的稳定块 ID，可用于后续读取或编辑
  type: string; // 块类型
  depth: number; // 块在原始 children 树中的层级

  markdown: string; // 面向 LLM 的正文阅读投影
  suggestedMarkdown?: string; // 尚未接受的 AI 建议内容投影

  features: string[]; // 高级格式或结构的提示标签，提醒模型这个块是否需要进一步 rich read
  fidelity: NoteBlockViewFidelity; // reader 对原始结构的理解完整度

  structure?: { // 仅 rich 模式返回的已知结构
    props: Record<string, unknown>;
    content: NoteBlockContent;
    aiContent?: unknown;
    unsupportedNodeTypes: string[]; // reader 发现但无法完整表达的节点类型
  };
}

export interface NoteViewResponse {
  resourceId: string;
  revision: string; // 本次读取对应的 Note 版本，可用于 edit_note
  detail: NoteViewDetail; // 读取模式
  truncated: boolean; // 是否因为 maxBlocks 限制省略了后续块
  blocks: NoteBlockView[];
}

interface FlattenedBlock {
  block: NoteBlock;
  depth: number;
}

const DEFAULT_MAX_BLOCKS = 200; // 没有指定 maxBlocks 时，最多返回 200 个块
const DEFAULT_CONTEXT_BLOCKS = 5; // 使用 aroundBlockId 时，默认返回目标块前后各 5 个块

// 当前 Markdown 投影认识的块类型（当前代码知道如何为它生成基本阅读投影）
const SIMPLE_BLOCK_TYPES = new Set([
  'paragraph',
  'heading',
  'quote',
  'bulletListItem',
  'numberedListItem',
  'checkListItem',
  'toggleListItem',
  'codeBlock',
  'highlightBlock',
  'mermaid',
  'table',
  'math',
]);

// 按阅读顺序摊平块树，同时保留每个块的层级
function flattenBlocks(blocks: NoteBlock[], depth = 0): FlattenedBlock[] {
  return blocks.flatMap((block) => [
    { block, depth },
    ...flattenBlocks(block.children, depth + 1),
  ]);
}

// 检是不是具有可渲染的表格结构
function isTableContent(value: unknown): value is NoteTableContent {
  return isRecord(value) && value.type === 'tableContent' && Array.isArray(value.rows);
}

// 检查是不是能够转换成纯文本的格式
function isRenderableContent(value: unknown): value is NoteBlockContent {
  return value === undefined || typeof value === 'string' || Array.isArray(value) || isTableContent(value);
}

// 收集 inline 特征
function inlineFeatures(items: NoteInline[], result: Set<string>): void {
  for (const item of items) { // 逐个处理文字、链接或公式
    if (item.type === 'inlineMath') { // 发现行内公式
      result.add('inlineMath');
      continue;
    }
    if (item.type === 'link') { // 发现链接
      result.add('link');
      inlineFeatures(item.content, result); // 继续检查链接显示文字，链接显示文字本身还可能带样式
      continue;
    }
    Object.keys(item.styles).forEach((style) => result.add(style));
  }
}

// 检测块特征
function detectFeatures(block: NoteBlock): string[] {
  // 收集一个块中所有可能影响编辑策略的特征
  const result = new Set<string>(); // 使用 Set 避免同一种能力标签重复出现

  if (Array.isArray(block.content)) inlineFeatures(block.content, result); // 普通 inline 块

  if (isTableContent(block.content)) { // 表格还要检查表头、列宽、合并和单元格样式
    result.add('table');
    if (block.content.headerRows > 0 || block.content.headerCols > 0) result.add('tableHeaders'); //只要存在表头行或表头列，就加入 tableHeaders
    if (block.content.columnWidths.some((width) => width !== 100)) result.add('columnWidths'); // 如果有列宽不是 100，说明存在自定义列宽，就加入 columnWidths

    for (const row of block.content.rows) { // 逐行逐单元格检查
      for (const cell of row.cells) {
        inlineFeatures(cell.content, result); // 检查单元格文字中的链接、公式和样式
        if (cell.props.colspan > 1 || cell.props.rowspan > 1) result.add('mergedCells'); // 跨度大于 1 说明存在合并单元格，就加入 mergedCells
        if (
          cell.props.backgroundColor !== 'default'
          || cell.props.textColor !== 'default'
          || cell.props.textAlignment !== 'left'
        ) { // 只要单元格拥有非默认颜色或对齐，就加入 cellStyle
          result.add('cellStyles');
        }
      }
    }
  }
  if (block.props.isToggleable === true || block.type === 'toggleListItem') result.add('toggle'); // 检测 toggle 结构，只要存在就加入 toggle
  if (block.props.checked !== undefined) result.add('checked'); // 只要存在 checked 属性，就加入 checked
  if (
    (block.props.backgroundColor !== undefined && block.props.backgroundColor !== 'default')
    || (block.props.textColor !== undefined && block.props.textColor !== 'default')
  ) { // 检测块级颜色，只要存在属性，就加入 blockColor 
    result.add('blockColor');
  }
  if (block.aiContent !== undefined) result.add('aiSuggestion'); // 当前块存在尚未接受的 AI 建议，就加入 aiSuggestion
  if (!SIMPLE_BLOCK_TYPES.has(block.type)) result.add('unknownBlock'); // Markdown 投影不认识这个块类型，就加入 unknownBlock
  block.readMetadata?.unsupportedNodeTypes.forEach((type) => result.add(`unsupported:${type}`));

  return [...result].sort(); // 固定返回顺序，便于调用方和测试稳定比较
}

// 从已经摊平的整篇笔记中选择最终要返回的块
function selectBlocks(
  flattened: FlattenedBlock[],
  request: NoteViewRequest,
): { selected: FlattenedBlock[]; truncated: boolean } {
  let candidates = flattened; // 默认候选范围是整篇笔记

  if (request.blockIds && request.blockIds.length > 0) { // 如果明确指定了块 ID，则优先使用它
    const ids = new Set(request.blockIds);
    candidates = flattened.filter(({ block }) => ids.has(block.id)); // 只保留明确指定的块
  } else if (request.aroundBlockId) { // 没有 blockIds 时，处理局部上下文
    const index = flattened.findIndex(({ block }) => block.id === request.aroundBlockId);
    if (index < 0) return { selected: [], truncated: false }; // 目标块不存在时返回空列表
    const before = request.before ?? DEFAULT_CONTEXT_BLOCKS;
    const after = request.after ?? DEFAULT_CONTEXT_BLOCKS;
    candidates = flattened.slice(Math.max(0, index - before), index + after + 1); // 截取目标块前后文
  }
  // 都没指定则是全文

  if ((request.detail ?? 'text') === 'outline') {
    candidates = candidates.filter(({ block }) => block.type === 'heading'); // outline 只返回标题块
  }
  const maxBlocks = request.maxBlocks ?? DEFAULT_MAX_BLOCKS;
  return {
    selected: candidates.slice(0, maxBlocks), // 取前 maxBlocks 个块
    truncated: candidates.length > maxBlocks, // 如果候选总数超过上限，标记响应不完整
  };
}

/**
 * 把内部递归、结构复杂的 Note 快照，转换成适合 LLM 阅读的扁平块列表
 */
export function createNoteView(snapshot: Note, request: NoteViewRequest = {}): NoteViewResponse {
  const detail = request.detail ?? 'text'; // 默认使用低噪声的 text 视图
  const flattened = flattenBlocks(snapshot.blocks); // 把递归块树展开成阅读顺序列表
  const { selected, truncated } = selectBlocks(flattened, request); // 根据请求裁剪最终范围
  const blocks = selected.map(({ block, depth }): NoteBlockView => { // 逐块构造 LLM 视图
    const view: NoteBlockView = {
      id: block.id,
      type: block.type,
      depth,
      markdown: renderNoteBlockMarkdown(block, depth),
      features: detectFeatures(block),
      fidelity: block.readMetadata?.fidelity ?? 'full',
    };
    if (block.aiContent !== undefined && isRenderableContent(block.aiContent)) {
      // aiContent 来自 Y.Map<unknown>，通过运行时检查后再生成建议内容投影
      view.suggestedMarkdown = renderNoteBlockMarkdown(
        { ...block, content: block.aiContent, aiContent: undefined, children: [] },
        depth,
      );
    }
    if (detail === 'rich') { // rich 模式按需附加 reader 已知的结构
      view.structure = {
        props: block.props,
        content: block.content,
        ...(block.aiContent === undefined ? {} : { aiContent: block.aiContent }),
        unsupportedNodeTypes: block.readMetadata?.unsupportedNodeTypes ?? [],
      };
    }
    return view;
  });

  return {
    resourceId: snapshot.resourceId,
    revision: snapshot.version,
    detail,
    truncated,
    blocks,
  };
}
