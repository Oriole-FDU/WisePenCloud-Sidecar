/** Markdown、Yjs writer 和 AI 读写共同使用的 Note 正文内容模型。 */

export interface NoteInlineText {
  type: 'text';
  text: string;
  styles: Record<string, boolean | string>;
}

export interface NoteInlineLink {
  type: 'link';
  href: string;
  content: NoteInlineText[];
}

export interface NoteInlineMath {
  type: 'inlineMath';
  props: { expression: string };
}

export type NoteInline = NoteInlineText | NoteInlineLink | NoteInlineMath;

export interface NoteTableCell {
  type: 'tableCell';
  content: NoteInline[];
  props: {
    colspan: number;
    rowspan: number;
    backgroundColor: string;
    textColor: string;
    textAlignment: string;
  };
}

export interface NoteTableContent {
  type: 'tableContent';
  columnWidths: number[];
  headerRows: number;
  headerCols: number;
  rows: Array<{ cells: NoteTableCell[] }>;
}

export type NoteBlockContent = NoteInline[] | NoteTableContent | string | undefined;

