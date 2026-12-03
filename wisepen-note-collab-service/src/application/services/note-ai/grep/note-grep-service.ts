import { NoteBlockContent, NoteTableContent } from '../../note/model/note-content-types';
import { Note, NoteBlock } from '../read/note-read-model';
import { isRecord } from '../utils';
import { renderNoteBlockPlainText } from '../read/note-markdown-codec';

export interface NoteGrepRequest {
  query: string; // 搜索内容
  caseSensitive?: boolean; //是否区分大小写
  maxMatches?: number; // 最多返回多少条结果
  blockIds?: string[]; // 可选参数，用来限制只搜索某些块，例如找到了一个章节再只想搜索这个章节中已经确定的几个块
  includeAiContent?: boolean; // 是否同时搜索尚未接受的 AI 建议
}

export interface NoteGrepMatch {
  blockId: string; // 命中内容所在块的稳定 ID
  blockType: string; // 匹配来自什么类型的块
  source: 'document' | 'aiSuggestion'; // 匹配来自哪里
  excerpt: string; // 返回匹配文字附近的上下文
}

export interface NoteGrepResponse {
  resourceId: string;
  revision: string; // 本次搜索对应的 Note 版本
  truncated: boolean;
  matches: NoteGrepMatch[];
}

const DEFAULT_MAX_MATCHES = 20;
const EXCERPT_CONTEXT_LENGTH = 80;

function flattenBlocks(blocks: NoteBlock[]): NoteBlock[] {
  return blocks.flatMap((block) => [block, ...flattenBlocks(block.children)]);
}

function isTableContent(value: unknown): value is NoteTableContent {
  return isRecord(value) && value.type === 'tableContent' && Array.isArray(value.rows);
}

// 检查是不是能够转换成纯文本的格式
function isRenderableContent(value: unknown): value is NoteBlockContent {
  return typeof value === 'string' || Array.isArray(value) || isTableContent(value);
}

function findIndex(text: string, query: string, caseSensitive: boolean): number {
  return caseSensitive
    ? text.indexOf(query)
    : text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
}

function excerptAround(text: string, index: number, queryLength: number): string {
  const start = Math.max(0, index - EXCERPT_CONTEXT_LENGTH);
  const end = Math.min(text.length, index + queryLength + EXCERPT_CONTEXT_LENGTH);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end)}${suffix}`;
}

/**
 * 用于在已经确定的一篇 Note 里，快速找到包含某段文字的块，而不必把整篇笔记读进模型上下文
 */
export function grepNote(snapshot: Note, request: NoteGrepRequest): NoteGrepResponse {
  // 先把每个块转换成纯文本投影，然后再搜索

  // 根据请求中的 blockIds 创建搜索范围
  const blockIds = request.blockIds ? new Set(request.blockIds) : undefined;
  // 把递归块树展开成阅读顺序列表，并按 blockIds 过滤（如果没有 blockIds 则保留所有块）
  const blocks = flattenBlocks(snapshot.blocks).filter((block) => !blockIds || blockIds.has(block.id));

  const maxMatches = request.maxMatches ?? DEFAULT_MAX_MATCHES;
  const matches: NoteGrepMatch[] = []; // 结果数组
  let truncated = false; // 结果是否因为 maxMatches 限制被截断

  for (const block of blocks) { // 逐块搜索
    const sources: Array<{ source: NoteGrepMatch['source']; content: NoteBlockContent }> = [];

    if (isRenderableContent(block.content)) {
      sources.push({source: 'document', content: block.content });
    }

    if (request.includeAiContent !== false && isRenderableContent(block.aiContent)) { 
      sources.push({ source: 'aiSuggestion', content: block.aiContent });
      // 按需加入 AI 建议内容
    }

    // 分别搜索当前用户正文和 AI 建议内容
    for (const candidate of sources) {
      const text = renderNoteBlockPlainText({ ...block, content: candidate.content }); // 把结构化内容转换为纯文本
      const index = findIndex(text, request.query, request.caseSensitive === true); // 查找查询文字第一次出现的位置
      if (index < 0) continue; // 没有命中就继续搜索
      if (matches.length >= maxMatches) { // 判断是否已经达到结果上限
        truncated = true;
        break;
      }
      matches.push({ // 构造并加入匹配结果
        blockId: block.id,
        blockType: block.type,
        source: candidate.source,
        excerpt: excerptAround(text, index, request.query.length), // 截取关键词前后的上下文
      });
    }
    if (truncated) break;
  }

  return {
    resourceId: snapshot.resourceId,
    revision: snapshot.version,
    truncated,
    matches,
  };
}
