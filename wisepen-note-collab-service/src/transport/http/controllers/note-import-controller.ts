import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import {
  ApiBody,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import {
  convertMarkdownToBlockNoteDocument,
  replaceRoomBlockNoteDocument,
} from '../../../application/services/note/import/note-markdown-import-service';
import { NoteMarkdownImportRequest } from '../../../application/services/note/import/note-markdown-import-types';
import { acquireRoom, releaseRoom } from '../../../application/services/yjs';
import { flushRoom } from '../../../application/services/yjs/yjs-snapshot-flusher';
import { R } from '../../../shared/types';
import { NoteMarkdownImportRequestDto } from '../dtos/note-import-dtos';

@ApiTags('Note Import')
@Controller('internal/note')
export class NoteImportController {
  @ApiOperation({
    summary: '将 Markdown 导入指定笔记',
    description: `
- 用途：供 NoteService 将完整 Markdown 正文物化为指定笔记资源的 BlockNote/Yjs 文档。
- 请求：resourceId 指定已由 NoteService 创建或确定的笔记资源；markdown 是需要导入的完整正文。
- 约束：仅允许通过 X-From-Source 校验的内部服务调用；resourceId 和 markdown 均不能为空；请求不能包含其他字段。
- 处理：先解析 Markdown 并构造未挂载的完整 Yjs 块树，再获取目标资源的共享 Room；在一个 transaction 中完整替换 document-store、清空旧 ai-content-store，并在返回前发送 FULL 快照。
- 失败：内部来源校验失败 -> HTTP 404；请求结构或 Markdown 内容非法 -> CommonError.REQUEST_PARAM_INVALID；目标快照加载或 FULL 快照发送失败 -> 请求失败且不返回成功。
- 响应：成功时返回空结果；Sidecar 不创建 Note 资源，也不返回 resourceId。
    `,
  })
  @Post('importMarkdown')
  @HttpCode(200)
  @ApiBody({ type: NoteMarkdownImportRequestDto, required: true })
  @ApiOkResponse({ description: 'Markdown 已写入并发送 FULL 快照' })
  async importMarkdown(
    @Body() body: NoteMarkdownImportRequestDto,
  ): Promise<R<null>> {
    const request = body as NoteMarkdownImportRequest;

    // 获取 Room 前完成 Markdown 解析和 detached Yjs 树构造
    const document = convertMarkdownToBlockNoteDocument(request.markdown);
    const room = await acquireRoom(request.resourceId.trim());
    try {
      replaceRoomBlockNoteDocument(room, document);
      await flushRoom(room, { forceFull: true });
      return {
        code: 200,
        key: null,
        msg: 'success',
        data: null,
      };
    } finally {
      releaseRoom(room);
    }
  }
}
