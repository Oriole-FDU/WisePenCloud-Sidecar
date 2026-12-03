import { NoteBlockContent } from '../../note/model/note-content-types';

/** AI 读取 Yjs 文档后使用的块投影，包括建议层和保真度信息。 */
export interface Note {
  resourceId: string;
  version: string;
  blocks: NoteBlock[];
}

/**
 * 从 Yjs 读取块时记录的保真度信息。
 *
 * full 表示当前 Note IR 能完整表达这个块；partial 表示内部节点发生了有损降级；
 * opaque 表示块类型不在 AI reader 的支持列表中。
 */
export interface NoteBlockReadMetadata {
  fidelity: 'full' | 'partial' | 'opaque';
  unsupportedNodeTypes: string[];
}

export interface NoteBlock {
  id: string;
  type: string;
  props: Record<string, unknown>;
  content: NoteBlockContent;
  aiContent?: unknown;
  children: NoteBlock[];
  readMetadata?: NoteBlockReadMetadata;
}
