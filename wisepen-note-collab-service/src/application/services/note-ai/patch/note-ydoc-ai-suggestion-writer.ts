import * as Y from 'yjs';
import {
  BlockLocation,
  createBlockContainer,
  ensureChildBlockGroup,
  ensureRootBlockGroup,
  findBlockLocation,
  setElementAttributes,
} from '../../note/yjs/note-ydoc-structure';

const AI_CONTENT_STORE = 'ai-content-store';
const INLINE_CONTENT_BLOCK_TYPES = new Set([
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
]);

export { findBlockLocation } from '../../note/yjs/note-ydoc-structure';
export type { BlockLocation } from '../../note/yjs/note-ydoc-structure';

/** 创建一个 AI 建议块使用的最小 BlockNote 结构占位 */
function createEmptyBlock(
  blockId: string,
  type: string,
  attributes: Record<string, unknown>,
): { container: Y.XmlElement; block: Y.XmlElement } {
  const { container, block } = createBlockContainer(blockId, type, attributes);
  if (type === 'table') {
    // 表格不能使用空 Y.XmlText 占位，需要构造一张最小可渲染的 1x1 空表格
    const row = new Y.XmlElement('tableRow');
    const cell = new Y.XmlElement('tableCell');
    setElementAttributes(cell, {
      backgroundColor: 'default',
      colspan: 1,
      colwidth: [100],
      rowspan: 1,
      textAlignment: 'left',
      textColor: 'default',
    });
    const paragraph = new Y.XmlElement('tableParagraph');
    paragraph.insert(0, [new Y.XmlText()]);
    cell.insert(0, [paragraph]);
    row.insert(0, [cell]);
    block.insert(0, [row]);
  } else if (INLINE_CONTENT_BLOCK_TYPES.has(type)) {
    // 只有 inline 内容块需要空 Y.XmlText；math、image、divider 等原子块使用自身属性
    block.insert(0, [new Y.XmlText()]);
  }
  return { container, block };
}

/**
 * 在指定锚点前后插入一个 AI 建议块的结构占位
 */
export function insertEmptyBlock(
  doc: Y.Doc,
  anchor: BlockLocation,
  position: 'before' | 'after',
  blockId: string,
  type: string,
  attributes: Record<string, unknown>,
): BlockLocation {
  const { container, block } = createEmptyBlock(blockId, type, attributes);

  // Yjs insert 是按数组位置插入；before 用锚点 index，after 用锚点 index + 1
  const index = anchor.index + (position === 'after' ? 1 : 0);
  anchor.parentGroup.insert(index, [container]);
  return { container, block, parentGroup: anchor.parentGroup, index };
}

/** 把一个空建议块追加为指定父块的最后一个子块 */
export function appendEmptyChildBlock(
  doc: Y.Doc,
  parentBlockId: string,
  blockId: string,
  type: string,
  attributes: Record<string, unknown>,
): BlockLocation | undefined {
  const parent = findBlockLocation(doc, parentBlockId);
  if (!parent) return undefined;
  const blockGroup = ensureChildBlockGroup(parent.container);
  const { container, block } = createEmptyBlock(blockId, type, attributes);
  const index = blockGroup.length;
  blockGroup.insert(index, [container]);
  return { container, block, parentGroup: blockGroup, index };
}

/**
 * 在文档根级 blockGroup 的块列表末尾插入一个 AI 建议块的结构占位
 *
 * document-store 的根级子节点必须是 blockGroup，AI blockContainer 不能直接挂在根上
 * 空文档没有可用锚点，新建笔记的首个 AI 建议块通过该入口写入
 */
export function appendEmptyRootBlock(
  doc: Y.Doc,
  blockId: string,
  type: string,
  attributes: Record<string, unknown>,
): BlockLocation {
  const blockGroup = ensureRootBlockGroup(doc);
  const { container, block } = createEmptyBlock(blockId, type, attributes);
  const index = blockGroup.length;
  blockGroup.insert(index, [container]);
  return { container, block, parentGroup: blockGroup, index };
}

/**
 * 获取存放 AI 内容覆盖层的 Y.Map
 */
export function getAiContentStore(doc: Y.Doc): Y.Map<unknown> {
  return doc.getMap<unknown>(AI_CONTENT_STORE);
}
