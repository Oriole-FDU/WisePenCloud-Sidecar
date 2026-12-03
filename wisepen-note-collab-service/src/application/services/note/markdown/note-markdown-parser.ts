import type {
  BlockContent,
  Definition,
  List,
  ListItem,
  Paragraph,
  PhrasingContent,
  Root,
  RootContent,
  Table,
} from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import {
  NoteBlockContent,
  NoteInline,
  NoteInlineText,
  NoteTableCell,
  NoteTableContent,
} from '../model/note-content-types';


// Markdown 解析后的 NoteBlock 树
export interface NoteBlockDraft {
  type: string; // 块类型
  attrs: Record<string, string | number | boolean>; // 块属性
  content: NoteBlockContent; // 当前块自身内容，不包含 children
  children: NoteBlockDraft[]; // 列表、引用等嵌套子块
}

// Markdown 转换错误
export class NoteMarkdownParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoteMarkdownParseError';
  }
}

type TextMark = 'bold' | 'italic' | 'strike' | 'code'; // Markdown 可映射的文字样式
type DefinitionMap = Map<string, { url: string; title?: string | null }>; // 引用式链接定义
type MarkdownImageNode = Extract<PhrasingContent, { type: 'image' | 'imageReference' }>;
// mdast phrasing nodes 转换后得到的连续 inline 内容或独立图片块
type ParsedPhrasingSegment =
  | { type: 'inline'; content: NoteInline[] }
  | { type: 'image'; block: NoteBlockDraft };

// 把当前启用的 Markdown marks 转换成 Note text styles
function createTextInline(text: string, marks: ReadonlySet<TextMark>): NoteInlineText {
  return {
    type: 'text',
    text,
    styles: Object.fromEntries([...marks].map((mark) => [mark, true])),
  };
}

/** 把直接图片或引用式图片节点解析成 Note image block */
function parseImageBlock(image: MarkdownImageNode, definitions: DefinitionMap): NoteBlockDraft {
  const definition = image.type === 'imageReference'
    ? definitions.get(image.identifier.toLowerCase())
    : undefined;
  if (image.type === 'imageReference' && !definition) {
    throw new NoteMarkdownParseError(`图片引用缺少定义: ${image.identifier}`);
  }
  const url = image.type === 'image' ? image.url : definition!.url;
  const alt = image.alt ?? '';
  return {
    type: 'image',
    attrs: {
      url,
      caption: alt,
      name: alt,
      showPreview: true,
      textAlignment: 'left',
    },
    content: undefined,
    children: [],
  };
}

// 将 inline 内容追加到末尾的 inline segment
// 末尾不是 inline 时创建新 segment
function appendInlineContentSegment(
  result: ParsedPhrasingSegment[],
  content: NoteInline[],
): void {
  if (content.length === 0) return;
  const previous = result[result.length - 1];
  if (previous?.type === 'inline') previous.content.push(...content);
  else result.push({ type: 'inline', content });
}

/**
 * 按原始顺序把 mdast phrasing nodes 转成 inline/image segments
 */
function parsePhrasingSegments(
  nodes: readonly PhrasingContent[],
  definitions: DefinitionMap,
  marks: ReadonlySet<TextMark> = new Set(),
): ParsedPhrasingSegment[] {
  const result: ParsedPhrasingSegment[] = [];
  for (const node of nodes) { // 按 Markdown 原始顺序转换每个 phrasing 节点
    // 文字
    if (node.type === 'text') {
      appendInlineContentSegment(result, [createTextInline(node.value, marks)]);
      continue;
    }
    // 行内代码
    if (node.type === 'inlineCode') {
      appendInlineContentSegment(result, [createTextInline(node.value, new Set([...marks, 'code']))]);
      continue;
    }
    // 行内公式
    if (node.type === 'inlineMath') {
      appendInlineContentSegment(result, [{ type: 'inlineMath', props: { expression: node.value } }]);
      continue;
    }
    // 行内折行
    if (node.type === 'break') {
      appendInlineContentSegment(result, [createTextInline('\n', marks)]);
      continue;
    }
    // 行内加粗、斜体、删除线
    if (node.type === 'strong' || node.type === 'emphasis' || node.type === 'delete') {
      const mark: TextMark = node.type === 'strong' ? 'bold' : node.type === 'emphasis' ? 'italic' : 'strike';
      for (const segment of parsePhrasingSegments(node.children, definitions, new Set([...marks, mark]))) {
        if (segment.type === 'inline') appendInlineContentSegment(result, segment.content);
        else result.push(segment);
      }
      continue;
    }
    // 行内链接
    if (node.type === 'link' || node.type === 'linkReference') {
      const definition = node.type === 'linkReference'
        ? definitions.get(node.identifier.toLowerCase())
        : undefined;
      const href = node.type === 'link' ? node.url : definition?.url;
      if (!href) {
        throw new NoteMarkdownParseError(`链接引用缺少定义: ${node.type === 'linkReference' ? node.identifier : ''}`);
      }
      const segments = parsePhrasingSegments(node.children, definitions, marks);
      if (segments.some((segment) => segment.type === 'image')) {
        throw new NoteMarkdownParseError('暂不支持带链接的 Markdown 图片');
      }
      const content = segments.flatMap((segment) => segment.type === 'inline' ? segment.content : []);
      if (content.some((item) => item.type !== 'text')) {
        throw new NoteMarkdownParseError('链接必须是文字');
      }
      appendInlineContentSegment(result, [{ type: 'link', href, content: content as NoteInlineText[] }]);
      continue;
    }
    // 行内图片
    if (node.type === 'image' || node.type === 'imageReference') {
      result.push({ type: 'image', block: parseImageBlock(node, definitions) });
      continue;
    }
    // HTML
    if (node.type === 'html') {
      throw new NoteMarkdownParseError('暂不支持 HTML，请使用 Markdown 语法');
    }
    throw new NoteMarkdownParseError(`不支持的 Markdown 行内语法: ${node.type}`);
  }
  return result;
}

/** 解析只能容纳 NoteInline 的上下文；遇到图片时使用调用方提供的场景错误 */
function parseInlineContent(
  nodes: readonly PhrasingContent[],
  definitions: DefinitionMap,
  imageError: string,
): NoteInline[] {
  const segments = parsePhrasingSegments(nodes, definitions);
  if (segments.some((segment) => segment.type === 'image')) {
    throw new NoteMarkdownParseError(imageError);
  }
  return segments.flatMap((segment) => segment.type === 'inline' ? segment.content : []);
}

// 创建一个尚未填入正文和 children 的 inline block
function createEmptyInlineBlock(type: string, attrs: NoteBlockDraft['attrs'] = {}): NoteBlockDraft {
  return { type, attrs, content: [], children: [] };
}

// 判断 NoteInline 数组中是否存在非空文字、非空链接文字或行内公式
function hasVisibleInlineContent(content: readonly NoteInline[]): boolean {
  return content.some((item) => {
    if (item.type === 'inlineMath') return true;
    if (item.type === 'link') return item.content.some((text) => text.text.trim().length > 0);
    return item.text.trim().length > 0;
  });
}

/** 按图片边界把一个 Markdown paragraph 拆成有序 paragraph/image blocks */
function parseParagraphBlocks(
  paragraph: Paragraph,
  definitions: DefinitionMap,
): NoteBlockDraft[] {
  return parsePhrasingSegments(paragraph.children, definitions).flatMap((segment) => {
    if (segment.type === 'image') return [segment.block];
    // 图片两侧只有空白时不创建没有可见内容的 paragraph
    if (!hasVisibleInlineContent(segment.content)) return [];
    return [{
      type: 'paragraph',
      attrs: {},
      content: segment.content,
      children: [],
    }];
  });
}

/**
 * 把一个 mdast listItem 转成单个 Note list block
 *
 * 首段拆分后的首个 paragraph 成为列表块正文，其余拆分块和后续节点成为 children
 */
function parseListItemBlock(
  item: ListItem,
  list: List,
  itemIndex: number,
  definitions: DefinitionMap,
): NoteBlockDraft {
  const checked = item.checked; // GFM task list 状态；null 表示普通列表
  const type = typeof checked === 'boolean'
    ? 'checkListItem'
    : list.ordered
      ? 'numberedListItem'
      : 'bulletListItem';

  // checklist 保留 checked；有序列表只在首项保留非 1 的起始编号
  const attrs: NoteBlockDraft['attrs'] = typeof checked === 'boolean'
    ? { checked }
    : list.ordered && itemIndex === 0 && (list.start ?? 1) !== 1
      ? { start: list.start ?? 1 }
      : {};

  const first = item.children[0];
  const block = createEmptyInlineBlock(type, attrs);
  let leadingChildren: NoteBlockDraft[] = [];
  let remaining: readonly RootContent[] = item.children; // 首段正文之外的节点会成为子块
  if (first?.type === 'paragraph') {
    const firstBlocks = parseParagraphBlocks(first, definitions);
    const leadingParagraph = firstBlocks[0];
    if (leadingParagraph?.type === 'paragraph') {
      block.content = leadingParagraph.content;
      leadingChildren = firstBlocks.slice(1);
    } else {
      leadingChildren = firstBlocks;
    }
    remaining = item.children.slice(1);
  }
  block.children = [
    ...leadingChildren,
    ...parseBlockNodes(remaining, definitions),
  ]; // 递归保留首段混排图片、嵌套列表和引用
  return block;
}

// 同一个 Markdown list 的每个 listItem 转成一个同级 Note 列表块
function parseListBlocks(
  list: List,
  definitions: DefinitionMap,
): NoteBlockDraft[] {
  return list.children.map((item, index) =>
    parseListItemBlock(item, list, index, definitions));
}

/**
 * 把 blockquote 转成单个 Note quote block
 *
 * 首段拆分后的首个 paragraph 成为 quote 正文，其余拆分块和后续节点成为 children
 */
function parseBlockquoteBlock(
  node: Extract<RootContent, { type: 'blockquote' }>,
  definitions: DefinitionMap,
): NoteBlockDraft {
  const first = node.children[0];
  const block = createEmptyInlineBlock('quote');
  let leadingChildren: NoteBlockDraft[] = [];
  let remaining: readonly RootContent[] = node.children;
  if (first?.type === 'paragraph') {
    const firstBlocks = parseParagraphBlocks(first, definitions);
    const leadingParagraph = firstBlocks[0];
    if (leadingParagraph?.type === 'paragraph') {
      block.content = leadingParagraph.content;
      leadingChildren = firstBlocks.slice(1);
    } else {
      leadingChildren = firstBlocks;
    }
    remaining = node.children.slice(1);
  }
  block.children = [
    ...leadingChildren,
    ...parseBlockNodes(remaining, definitions),
  ]; // 递归保留首段混排图片和引用内部结构
  return block;
}

// 创建不合并、不着色的 Markdown 单元格，并保留 GFM 列对齐
function parseTableCell(
  nodes: readonly PhrasingContent[],
  alignment: NoteTableCell['props']['textAlignment'],
  definitions: DefinitionMap,
): NoteTableCell {
  return {
    type: 'tableCell',
    content: parseInlineContent(nodes, definitions, 'Markdown 表格单元格暂不支持图片'),
    props: {
      colspan: 1, // Markdown 不处理合并单元格
      rowspan: 1,
      backgroundColor: 'default', // Markdown 不处理颜色
      textColor: 'default',
      textAlignment: alignment, // 只保留 GFM 明确表达的对齐
    },
  };
}

/**
 * 把 GFM table 转成 Note table block
 *
 * 表格必须是矩形；第一行为表头
 * 只保留文字和列对齐，不处理合并、列宽和颜色
 */
function parseTableBlock(
  table: Table,
  definitions: DefinitionMap,
): NoteBlockDraft {
  const columnCount = Math.max(0, ...table.children.map((row) => row.children.length)); // 以最长行计算列数
  if (columnCount === 0 || table.children.some((row) => row.children.length !== columnCount)) {
    throw new NoteMarkdownParseError('Markdown 表格必须是非空且每行列数一致的矩形');
  }
  // mdast 中缺失的对齐统一回退为 left
  const alignments = Array.from({ length: columnCount }, (_, index) => {
    const alignment = table.align?.[index];
    return alignment === 'center' || alignment === 'right' ? alignment : 'left';
  });
  const rows: NoteTableContent['rows'] = table.children.map((row) => ({
    cells: row.children.map((cell, index) =>
      parseTableCell(cell.children, alignments[index], definitions)),
  }));
  return {
    type: 'table',
    attrs: {},
    content: {
      type: 'tableContent',
      columnWidths: Array.from({ length: columnCount }, () => 100), // Markdown 无列宽语义，使用默认宽度
      headerRows: rows.length > 0 ? 1 : 0, // GFM table 的第一行是表头
      headerCols: 0, // GFM table 不表达表头列
      rows,
    },
    children: [],
  };
}

/**
 * 递归把 mdast block nodes 转成 NoteBlockDraft[]
 */
function parseBlockNodes(
  nodes: readonly RootContent[],
  definitions: DefinitionMap,
): NoteBlockDraft[] {
  const blocks: NoteBlockDraft[] = [];
  for (const node of nodes) { // 按 Markdown 文档原始顺序生成 Note 块
    // 分派块类型，转换当前块自身内容，然后递归转换嵌套 children
    if (node.type === 'paragraph') {
      blocks.push(...parseParagraphBlocks(node, definitions));
      continue;
    }
    if (node.type === 'heading') {
      blocks.push({
        type: 'heading',
        attrs: { level: node.depth },
        content: parseInlineContent(node.children, definitions, 'Markdown 标题暂不支持图片'),
        children: [],
      });
      continue;
    }
    if (node.type === 'list') {
      blocks.push(...parseListBlocks(node, definitions));
      continue;
    }
    if (node.type === 'blockquote') {
      blocks.push(parseBlockquoteBlock(node, definitions));
      continue;
    }
    if (node.type === 'code') {
      blocks.push({
        type: 'codeBlock',
        attrs: { language: node.lang?.trim() || 'text' },
        content: [createTextInline(node.value, new Set())],
        children: [],
      });
      continue;
    }
    if (node.type === 'math') {
      blocks.push({ type: 'math', attrs: {}, content: node.value, children: [] });
      continue;
    }
    if (node.type === 'table') {
      blocks.push(parseTableBlock(node, definitions));
      continue;
    }
    if (node.type === 'thematicBreak') {
      blocks.push({ type: 'divider', attrs: {}, content: undefined, children: [] });
      continue;
    }
    // raw HTML 没有安全、无损的 Note 映射，不降级成普通文字
    if (node.type === 'html') throw new NoteMarkdownParseError('暂不支持 HTML，请使用 Markdown 语法');

    if (node.type === 'definition') continue; // 链接定义本身不产生可见块
    throw new NoteMarkdownParseError(`不支持的 Markdown 块语法: ${node.type}`);
  }
  return blocks;
}

// 收集 `[label]: url` 形式的引用式链接定义，为linkReference、imageReference节点提供目标
function collectDefinitions(root: Root): DefinitionMap {
  return new Map(
    root.children
      .filter((node): node is Definition => node.type === 'definition')
      .map((definition) => [definition.identifier.toLowerCase(), definition]),
  );
}

// 使用与前端 BlockNote Markdown import 相同的 remark/GFM 解析体系
const markdownProcessor = unified()
  .use(remarkParse) // 基础 Markdown AST
  .use(remarkGfm) // 表格、删除线和任务列表等 GFM 语法
  .use(remarkMath); // $...$ 和 $$...$$ 数学语法

/**
 * 把一段 Markdown 解析成可插入的 Note 块树
 */
export function parseNoteMarkdown(value: string): NoteBlockDraft[] {
  // 解析标准 Markdown，得到保留父子关系的 mdast
  const normalized = value.replace(/\r\n?/g, '\n'); // 统一换行为 LF
  const root = markdownProcessor.runSync(markdownProcessor.parse(normalized)) as Root; // 生成 mdast

  // 收集引用式链接定义
  const definitions = collectDefinitions(root);
  // 递归生成 Note 块树
  const blocks = parseBlockNodes(root.children, definitions);
  // 空输入不能生成没有内容的插入操作
  if (blocks.length === 0) throw new NoteMarkdownParseError('Markdown 必须至少包含一个可写入的块');
  return blocks;
}