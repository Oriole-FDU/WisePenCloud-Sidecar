/**
 * 将不带 ID 的 NoteBlockDraft 树转换为真实的 BlockNote/Yjs 文档
 *
 * 与 AI Diff writer 不同，本模块把内容直接写入 document-store，不创建建议占位块，也不把正文放入 ai-content-store
 * 写入时先在未挂载状态下构造完整的 blockGroup，再在一次 Yjs transaction 中替换正文
 */
import { randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import { NoteBlockContent, NoteInline, NoteTableContent } from '../model/note-content-types';
import { NoteBlockDraft } from '../markdown/note-markdown-parser';
import {
  createBlockContainer,
  DOCUMENT_STORE,
  setElementAttributes,
} from './note-ydoc-structure';

const INLINE_BLOCK_TYPES = new Set([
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
const ATOMIC_BLOCK_TYPES = new Set(['math', 'image', 'divider']);

export type NoteBlockIdFactory = (path: readonly number[]) => string;

function appendInlineContent(parent: Y.XmlElement, content: readonly NoteInline[]): void {
  let insertIndex = 0;
  // 连续 text/link 先累积为一个 Y.XmlText delta
  // 遇到 inlineMath 才刷新并插入原子节点
  let textDelta: Array<{ insert: string; attributes?: Record<string, unknown> }> = [];
  const flushText = () => {
    if (textDelta.length === 0) return;
    const text = new Y.XmlText();
    text.applyDelta(textDelta);
    parent.insert(insertIndex, [text]);
    insertIndex += 1;
    textDelta = [];
  };

  for (const item of content) {
    if (item.type === 'text') {
      textDelta.push({
        insert: item.text,
        ...(Object.keys(item.styles).length > 0 ? { attributes: item.styles } : {}),
      });
      continue;
    }
    if (item.type === 'link') {
      for (const text of item.content) {
        textDelta.push({
          insert: text.text,
          attributes: { ...text.styles, link: { href: item.href } },
        });
      }
      continue;
    }
    flushText();
    const math = new Y.XmlElement('inlineMath');
    math.setAttribute('expression', item.props.expression);
    parent.insert(insertIndex, [math]);
    insertIndex += 1;
  }
  flushText();
  if (insertIndex === 0) parent.insert(0, [new Y.XmlText()]);
}

function appendTableContent(table: Y.XmlElement, content: NoteTableContent): void {
  content.rows.forEach((row, rowIndex) => {
    const rowElement = new Y.XmlElement('tableRow');
    row.cells.forEach((cell, columnIndex) => {
      // headerRows/headerCols 的并集决定 tableHeader，其余单元格使用 tableCell
      const isHeader = rowIndex < content.headerRows || columnIndex < content.headerCols;
      const cellElement = new Y.XmlElement(isHeader ? 'tableHeader' : 'tableCell');
      setElementAttributes(cellElement, {
        backgroundColor: cell.props.backgroundColor,
        colspan: cell.props.colspan,
        colwidth: [content.columnWidths[columnIndex] ?? 100],
        rowspan: cell.props.rowspan,
        textAlignment: cell.props.textAlignment,
        textColor: cell.props.textColor,
      });
      const paragraph = new Y.XmlElement('tableParagraph');
      appendInlineContent(paragraph, cell.content);
      cellElement.insert(0, [paragraph]);
      rowElement.insert(columnIndex, [cellElement]);
    });
    table.insert(rowIndex, [rowElement]);
  });
}

function writeBlockContent(
  block: Y.XmlElement,
  type: string,
  content: NoteBlockContent,
): void {
  if (INLINE_BLOCK_TYPES.has(type)) {
    if (!Array.isArray(content)) throw new Error(`${type} 缺少 inline content`);
    appendInlineContent(block, content);
    return;
  }
  if (type === 'table') {
    if (!content || Array.isArray(content) || typeof content === 'string') {
      throw new Error('table 缺少 tableContent');
    }
    appendTableContent(block, content);
    return;
  }
  if (type === 'math') {
    if (typeof content !== 'string') throw new Error('math 缺少 expression');
    block.setAttribute('expression', content);
    return;
  }
  if (ATOMIC_BLOCK_TYPES.has(type) && content === undefined) return;
  throw new Error(`不支持写入 Note block type: ${type}`);
}

function buildBlockContainer(
  draft: NoteBlockDraft,
  path: readonly number[],
  createBlockId: NoteBlockIdFactory,
): Y.XmlElement {
  const { container, block } = createBlockContainer(
    createBlockId(path),
    draft.type,
    draft.attrs,
  );
  writeBlockContent(block, draft.type, draft.content);
  if (draft.children.length > 0) {
    const children = new Y.XmlElement('blockGroup');
    draft.children.forEach((child, index) =>
      children.insert(index, [buildBlockContainer(child, [...path, index], createBlockId)]));
    // container 索引 0 已是业务 block，嵌套 blockGroup 固定追加在其后
    container.insert(1, [children]);
  }
  return container;
}

/** 构造尚未挂载到 Y.Doc 的完整根级 blockGroup */
export function buildNoteDocumentGroup(
  drafts: readonly NoteBlockDraft[],
  createBlockId: NoteBlockIdFactory = () => randomUUID(),
): Y.XmlElement {
  const group = new Y.XmlElement('blockGroup');
  drafts.forEach((draft, index) =>
    group.insert(index, [buildBlockContainer(draft, [index], createBlockId)]));
  return group;
}

/** 用已构造的 blockGroup 完整替换正文，并清除引用旧 block ID 的 AI 建议 */
export function replaceNoteDocument(
  doc: Y.Doc,
  group: Y.XmlElement,
  origin?: unknown,
): void {
  const root = doc.getXmlFragment(DOCUMENT_STORE);
  doc.transact(() => {
    if (root.length > 0) root.delete(0, root.length);
    root.insert(0, [group]);
    doc.getMap('ai-content-store').clear();
  }, origin);
}
