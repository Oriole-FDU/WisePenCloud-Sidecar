import {
  Body,
  Controller,
  Header,
  HttpCode,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBody,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { acquireRoom, releaseRoom } from '../../../application/services/yjs';
import { flushRoom } from '../../../application/services/yjs/yjs-snapshot-flusher';
import {
  applyPatchToActiveRoom,
  applySemanticEditsToActiveRoom,
  createNoteView,
  grepNote,
  readActiveRoom,
} from '../../../application/services/note-ai/service';
import {
  NoteGrepRequest,
  NotePatchRequest,
  NoteReadRequest,
  NotePatchResponse,
  NoteSemanticEditRequest,
  NoteViewRequest,
} from '../../../application/services/note-ai/request-types';
import { encodeNoteXml } from '../../../application/services/note-ai/read/note-xml-codec';
import { getSecurityContext } from '../../../shared/context/request-context-holder';
import { CommonError, PermissionError, ServiceError } from '../../../shared/errors';
import { checkSecurityPolicy } from '../../../shared/security/security-aspect';
import { R } from '../../../shared/types';
import { checkPermission } from '../../../infrastructure/external-client/resource-service-client';
import {
  NoteGrepRequestDto,
  NotePatchRequestDto,
  NoteReadRequestDto,
  NoteSemanticEditRequestDto,
  NoteViewRequestDto,
} from '../dtos/ai-note-dtos';

function requireResourceId(resourceId: string | undefined): string {
  const normalized = typeof resourceId === 'string' ? resourceId.trim() : '';
  if (!normalized) {
    throw new ServiceError(CommonError.REQUEST_PARAM_REQUIRED_MISSING, '缺少 resourceId');
  }
  return normalized;
}

@ApiTags('AI Note')
@ApiSecurity('UserID')
@ApiHeader({
  name: 'X-Group-Role-Map',
  required: false,
  description: '用户小组角色 JSON。',
  example: '{"10001":0}',
})
@Controller('internal/ai-note')
export class AiNoteController {
  @ApiOperation({
    summary: '按范围以紧凑 XML 读取笔记',
    description: `
- 用途：为内部 AI 工具提供当前笔记协作状态的紧凑 XML 表示。
- 请求：resourceId 指定目标笔记；scope 可选，指定整篇、离散块、子树或块区间；includeAiContent 控制是否包含 AI 建议内容。
- 约束：当前用户必须已登录并拥有目标资源 VIEW 动作；scope 中使用的 blockId 必须来自目标笔记。
- 处理：获取目标资源的共享 Room；Room 不存在时从 NoteService 最新快照加载 Y.Doc，按 scope 裁剪块树并编码为 XML；不修改笔记内容。
- 失败：缺少 resourceId -> CommonError.REQUEST_PARAM_REQUIRED_MISSING；未登录 -> PermissionError.NOT_LOGIN；无 VIEW 权限 -> PermissionError.PERMISSION_DENIED；请求结构非法 -> CommonError.REQUEST_PARAM_INVALID。
- 响应：返回 application/xml；document 携带 resourceId 和 Yjs 内容版本，块 ID 均为笔记中的真实 blockId。
    `,
  })
  @Post('readXml')
  @HttpCode(200)
  @Header('Content-Type', 'application/xml; charset=utf-8')
  @ApiQuery({ name: 'resourceId', required: true, description: '笔记资源 ID。' })
  @ApiBody({ type: NoteReadRequestDto, required: false })
  @ApiOkResponse({
    description: '读取成功；块 ID 为笔记中真实的块 ID',
    content: {
      'application/xml': {
        schema: { type: 'string' },
        example: '<document resourceId="note-1" version="yjs-v1:example"><paragraph id="kV9mQ2x9Kd0pTr4LwZ1s">第一句。</paragraph></document>',
      },
    },
  })
  async readXml(
    @Query('resourceId') resourceId: string | undefined,
    @Body() request: NoteReadRequestDto | undefined,
  ): Promise<string> {
    checkSecurityPolicy({ login: true });
    const securityContext = getSecurityContext()!;
    const userId = securityContext.userId!;
    const normalizedResourceId = requireResourceId(resourceId);
    const permission = await checkPermission(
      normalizedResourceId,
      userId,
      securityContext.groupRoleMap,
    );
    if (
      permission.resourceAccessRole === 'NONE' ||
      !permission.allowedActions?.includes('VIEW')
    ) {
      throw new ServiceError(PermissionError.PERMISSION_DENIED);
    }
    const readRequest = (request ?? {}) as NoteReadRequest;
    const room = await acquireRoom(normalizedResourceId);
    try {
      return encodeNoteXml(readActiveRoom(room, readRequest));
    } finally {
      releaseRoom(room);
    }
  }

  @ApiOperation({
    summary: '读取面向 AI 的浅层笔记视图',
    description: `
- 用途：以浅层 Markdown 块列表读取当前笔记协作状态，降低 AI 解析递归结构的成本。
- 请求：resourceId 指定目标笔记；detail 可选 text、outline 或 rich；blockIds、aroundBlockId、before、after 和 maxBlocks 控制读取范围；includeAiContent 控制是否读取建议内容。
- 约束：当前用户必须已登录并拥有目标资源 VIEW 动作；blockIds 与 aroundBlockId 不能同时使用；rich 全量读取最多 50 块。
- 处理：获取目标资源的共享 Room 并读取最新 Y.Doc，将选中块投影为浅层视图；每个块标记 features 和 fidelity，rich 模式额外返回当前已知结构；不修改笔记内容。
- 失败：缺少 resourceId -> CommonError.REQUEST_PARAM_REQUIRED_MISSING；未登录 -> PermissionError.NOT_LOGIN；无 VIEW 权限 -> PermissionError.PERMISSION_DENIED；范围或 detail 组合非法 -> CommonError.REQUEST_PARAM_INVALID。
- 响应：data.blocks 返回浅层块列表，data.revision 返回 Yjs 内容版本；请求 rich 时按块返回已知结构和保真度。
    `,
  })
  @Post('read')
  @HttpCode(200)
  @ApiQuery({ name: 'resourceId', required: true, description: '笔记资源 ID。' })
  @ApiBody({ type: NoteViewRequestDto, required: false })
  @ApiOkResponse({ description: '读取成功；浅层块列表位于 data.blocks' })
  async read(
    @Query('resourceId') resourceId: string | undefined,
    @Body() request: NoteViewRequestDto | undefined,
  ): Promise<R<ReturnType<typeof createNoteView>>> {
    checkSecurityPolicy({ login: true });
    const securityContext = getSecurityContext()!;
    const userId = securityContext.userId!;
    const normalizedResourceId = requireResourceId(resourceId);
    const permission = await checkPermission(
      normalizedResourceId,
      userId,
      securityContext.groupRoleMap,
    );
    if (
      permission.resourceAccessRole === 'NONE'
      || !permission.allowedActions?.includes('VIEW')
    ) {
      throw new ServiceError(PermissionError.PERMISSION_DENIED);
    }
    const viewRequest = (request ?? {}) as NoteViewRequest;
    const room = await acquireRoom(normalizedResourceId);
    try {
      const snapshot = readActiveRoom(room, {
        includeAiContent: viewRequest.includeAiContent,
      });
      return {
        code: 200,
        key: null,
        msg: 'success',
        data: createNoteView(snapshot, viewRequest),
      };
    } finally {
      releaseRoom(room);
    }
  }

  @ApiOperation({
    summary: '在当前笔记中搜索文本',
    description: `
- 用途：在指定笔记的当前协作状态中按块搜索可见文本，不依赖可能延迟的资源搜索索引。
- 请求：resourceId 指定目标笔记；query 是搜索文本；caseSensitive、maxMatches、blockIds 和 includeAiContent 可选。
- 约束：当前用户必须已登录并拥有目标资源 VIEW 动作；query 不能为空；maxMatches 范围为 1 到 100，blockIds 最多 200 个。
- 处理：获取目标资源的共享 Room，读取最新 Y.Doc，将正文和可选 AI 建议投影为可见文本，并在指定块范围内执行匹配；不修改笔记内容。
- 失败：缺少 resourceId -> CommonError.REQUEST_PARAM_REQUIRED_MISSING；未登录 -> PermissionError.NOT_LOGIN；无 VIEW 权限 -> PermissionError.PERMISSION_DENIED；查询参数非法 -> CommonError.REQUEST_PARAM_INVALID。
- 响应：data.matches 返回匹配块 ID、命中来源及上下文摘要，可用于后续局部读取或语义编辑。
    `,
  })
  @Post('grep')
  @HttpCode(200)
  @ApiQuery({ name: 'resourceId', required: true, description: '笔记资源 ID。' })
  @ApiBody({ type: NoteGrepRequestDto, required: true })
  @ApiOkResponse({ description: '搜索成功；匹配结果位于 data.matches' })
  async grep(
    @Query('resourceId') resourceId: string | undefined,
    @Body() request: NoteGrepRequestDto,
  ): Promise<R<ReturnType<typeof grepNote>>> {
    checkSecurityPolicy({ login: true });
    const securityContext = getSecurityContext()!;
    const userId = securityContext.userId!;
    const normalizedResourceId = requireResourceId(resourceId);
    const permission = await checkPermission(
      normalizedResourceId,
      userId,
      securityContext.groupRoleMap,
    );
    if (
      permission.resourceAccessRole === 'NONE'
      || !permission.allowedActions?.includes('VIEW')
    ) {
      throw new ServiceError(PermissionError.PERMISSION_DENIED);
    }
    const grepRequest = request as NoteGrepRequest;
    const room = await acquireRoom(normalizedResourceId);
    try {
      const snapshot = readActiveRoom(room, {
        includeAiContent: grepRequest.includeAiContent,
      });
      return {
        code: 200,
        key: null,
        msg: 'success',
        data: grepNote(snapshot, grepRequest),
      };
    } finally {
      releaseRoom(room);
    }
  }

  @ApiOperation({
    summary: '原子应用 AI 笔记语义编辑',
    description: `
- 用途：通过精确文本替换、表格单元格替换、删除和 Markdown 插入操作生成 AI 内容建议，不要求调用方重建完整 BlockNote 结构。
- 请求：resourceId 指定目标笔记；version 是调用方读取到的 Yjs 内容版本；edits 按顺序描述 1 到 100 条语义编辑。
- 约束：当前用户必须已登录并拥有目标资源 EDIT 动作；所有编辑必须整体通过预检；图片、分隔线等暂不支持 atomic AI Diff 的块不能作为插入建议。
- 处理：读取当前 Room 中的真实块和建议层，解析 Markdown、规划确定性 blockId 并检查锚点、内容和重试状态；全部通过后在一个 Yjs transaction 中写入建议层，未明确修改的属性、层级、格式和表格布局保持不变。
- 失败：缺少 resourceId -> CommonError.REQUEST_PARAM_REQUIRED_MISSING；未登录 -> PermissionError.NOT_LOGIN；无 EDIT 权限 -> PermissionError.PERMISSION_DENIED；请求结构非法 -> CommonError.REQUEST_PARAM_INVALID；业务冲突不抛异常，在 data.status=conflict 和 data.conflict 中返回。
- 响应：data.status 为 proposed、unchanged 或 conflict；data.impact 返回实际建议变化数量，data.resultVersion 返回处理后的 Yjs 内容版本。
    `,
  })
  @Post('edit')
  @HttpCode(200)
  @ApiQuery({ name: 'resourceId', required: true, description: '笔记资源 ID。' })
  @ApiBody({ type: NoteSemanticEditRequestDto, required: true })
  @ApiOkResponse({ description: '处理完成；data.status 表示 proposed、unchanged 或 conflict' })
  async edit(
    @Query('resourceId') resourceId: string | undefined,
    @Body() request: NoteSemanticEditRequestDto,
  ): Promise<R<ReturnType<typeof applySemanticEditsToActiveRoom>>> {
    checkSecurityPolicy({ login: true });
    const securityContext = getSecurityContext()!;
    const userId = securityContext.userId!;
    const normalizedResourceId = requireResourceId(resourceId);
    const permission = await checkPermission(
      normalizedResourceId,
      userId,
      securityContext.groupRoleMap,
    );
    if (
      permission.resourceAccessRole === 'NONE'
      || !permission.allowedActions?.includes('EDIT')
    ) {
      throw new ServiceError(PermissionError.PERMISSION_DENIED);
    }
    const room = await acquireRoom(normalizedResourceId);
    try {
      const data = applySemanticEditsToActiveRoom(
        room,
        request as NoteSemanticEditRequest,
        userId,
      );
      if (data.resultVersion !== data.currentVersion) {
        await flushRoom(room, { forceFull: room.connections.size === 0 });
      }
      return {
        code: 200,
        key: null,
        msg: 'success',
        data,
      };
    } finally {
      releaseRoom(room);
    }
  }

  @ApiOperation({
    summary: '向笔记写入结构化 AI Diff',
    description: `
- 用途：将内部 AI 工具生成的低层结构化 Diff 写入目标笔记的 AI 建议层。
- 请求：resourceId 指定目标笔记；patchId 标识本次 patch；version 是调用方读取到的 Yjs 内容版本；operations 描述 1 到 200 条插入、追加、替换或删除操作。
- 约束：当前用户必须已登录并拥有目标资源 EDIT 动作；operation 的 opId 在同一请求内必须唯一；块类型和内容必须符合 patch codec 支持范围。
- 处理：获取目标资源的共享 Room，按真实 blockId 逐项应用建议；请求版本不一致仅通过 modified 标记，不阻止仍可执行的操作；发生写入时在返回前发送快照。
- 失败：缺少 resourceId -> CommonError.REQUEST_PARAM_REQUIRED_MISSING；未登录 -> PermissionError.NOT_LOGIN；无 EDIT 权限 -> PermissionError.PERMISSION_DENIED；请求结构非法 -> CommonError.REQUEST_PARAM_INVALID；单条操作冲突不抛异常，在 data.results 中返回 conflict。
- 响应：data.results 返回逐操作 applied、unchanged 或 conflict 结果，data.resultVersion 返回处理后的 Yjs 内容版本。
    `,
  })
  @Post('apply')
  @HttpCode(200)
  @ApiQuery({ name: 'resourceId', required: true, description: '笔记资源 ID。' })
  @ApiBody({ type: NotePatchRequestDto, required: true })
  @ApiOkResponse({ description: '处理完成；逐操作结果位于 data.results' })
  async apply(
    @Query('resourceId') resourceId: string | undefined,
    @Body() request: NotePatchRequestDto,
  ): Promise<R<NotePatchResponse>> {
    checkSecurityPolicy({ login: true });
    const securityContext = getSecurityContext()!;
    const userId = securityContext.userId!;
    const normalizedResourceId = requireResourceId(resourceId);
    const permission = await checkPermission(
      normalizedResourceId,
      userId,
      securityContext.groupRoleMap,
    );
    if (
      permission.resourceAccessRole === 'NONE' ||
      !permission.allowedActions?.includes('EDIT')
    ) {
      throw new ServiceError(PermissionError.PERMISSION_DENIED);
    }
    const room = await acquireRoom(normalizedResourceId);
    try {
      const data = applyPatchToActiveRoom(room, request as NotePatchRequest, userId);
      if (data.resultVersion !== data.currentVersion) {
        await flushRoom(room, { forceFull: room.connections.size === 0 });
      }
      return {
        code: 200,
        key: null,
        msg: 'success',
        data,
      };
    } finally {
      releaseRoom(room);
    }
  }
}
