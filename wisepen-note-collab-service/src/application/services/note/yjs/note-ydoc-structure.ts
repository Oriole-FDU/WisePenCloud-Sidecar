/**
 * BlockNote 文档在 Yjs 中的结构操作
 */
import * as Y from 'yjs';

export const DOCUMENT_STORE = 'document-store';
export type XmlParent = Y.XmlFragment | Y.XmlElement;

export interface BlockLocation {
  container: Y.XmlElement;
  block: Y.XmlElement;
  parentGroup: XmlParent;
  index: number;
}

/** 找到 blockContainer 中承载子块的 blockGroup */
function findChildGroup(container: Y.XmlElement): Y.XmlElement | undefined {
  return container.toArray().find(
    (child): child is Y.XmlElement =>
      child instanceof Y.XmlElement && child.nodeName === 'blockGroup',
  );
}

/** 找到 blockContainer 中真正的业务块元素 */
function findBlockElement(container: Y.XmlElement): Y.XmlElement | undefined {
  return container.toArray().find(
    (child): child is Y.XmlElement =>
      child instanceof Y.XmlElement && child.nodeName !== 'blockGroup',
  );
}

/** 在一个 XML group 中递归定位指定 blockContainer */
function findLocationInGroup(group: XmlParent, blockId: string): BlockLocation | undefined {
  const children = group.toArray();
  for (let index = 0; index < children.length; index += 1) {
    const container = children[index];
    if (!(container instanceof Y.XmlElement)) continue;

    // 正常块节点是 blockContainer；遇到 blockGroup 时继续递归进入子块列表
    if (container.nodeName !== 'blockContainer') {
      if (container.nodeName === 'blockGroup') {
        const nested = findLocationInGroup(container, blockId);
        if (nested) return nested;
      }
      continue;
    }
    const block = findBlockElement(container);
    // blockId 挂在 blockContainer 上，而不是 paragraph、heading、table 等业务节点上
    if (container.getAttribute('id') === blockId && block) {
      // 同时返回父 group 和索引，供调用方执行同级 before/after 插入
      return { container, block, parentGroup: group, index };
    }
    const childGroup = findChildGroup(container);
    if (childGroup) {
      const nested = findLocationInGroup(childGroup, blockId);
      if (nested) return nested;
    }
  }
  return undefined;
}

/** 在整篇 Y.Doc 中按 blockContainer ID 定位块 */
export function findBlockLocation(doc: Y.Doc, blockId: string): BlockLocation | undefined {
  return findLocationInGroup(doc.getXmlFragment(DOCUMENT_STORE), blockId);
}

/** 给 Y.XmlElement 设置属性并跳过 undefined */
export function setElementAttributes(
  element: Y.XmlElement,
  attributes: Record<string, unknown>,
): void {
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) element.setAttribute(key, value as string);
  }
}

/**
 * 为新块生成 BlockNote 所需的默认属性
 *
 * 默认值必须与 WisePenView 当前注册的 block specs 保持一致
 * 调用方提供的显式属性会在 createBlockContainer 中覆盖这里的默认值
 */
export function defaultBlockAttributes(type: string): Record<string, unknown> {
  if (type === 'table') return { textColor: 'default' };
  if (type === 'math') return { expression: '', autoEdit: false };
  if (type === 'codeBlock') return { language: 'text' };
  if (type === 'image') {
    return {
      backgroundColor: 'default',
      caption: '',
      name: '',
      showPreview: true,
      textAlignment: 'left',
      url: '',
    };
  }
  if (type === 'divider') return {};
  if (type === 'highlightBlock') {
    return {
      icon: '💡',
      highlightBackgroundColor: 'default',
      highlightBorderColor: 'auto',
      highlightTextColor: 'default',
      textAlignment: 'left',
    };
  }
  if (type === 'quote') return { backgroundColor: 'default', textColor: 'default' };
  const common = {
    backgroundColor: 'default',
    textColor: 'default',
    textAlignment: 'left',
  };
  if (type === 'heading') return { ...common, level: 1, isToggleable: false };
  if (type === 'checkListItem') return { ...common, checked: false };
  return common;
}

/** 创建带 ID 和默认属性的 blockContainer 与业务 block，不写入正文内容 */
export function createBlockContainer(
  blockId: string,
  type: string,
  attributes: Record<string, unknown>,
): { container: Y.XmlElement; block: Y.XmlElement } {
  // blockId 存放在 blockContainer 上
  const container = new Y.XmlElement('blockContainer');
  container.setAttribute('id', blockId);

  const block = new Y.XmlElement(type);
  // 显式属性覆盖 BlockNote 默认属性
  setElementAttributes(block, { ...defaultBlockAttributes(type), ...attributes });
  container.insert(0, [block]);
  return { container, block };
}

/** 获取或创建指定 blockContainer 中承载嵌套子块的 blockGroup */
export function ensureChildBlockGroup(container: Y.XmlElement): Y.XmlElement {
  const existing = findChildGroup(container);
  if (existing) return existing;
  const group = new Y.XmlElement('blockGroup');
  container.insert(container.length, [group]);
  return group;
}

/** 获取或创建 document-store 中承载顶层块的根级 blockGroup */
export function ensureRootBlockGroup(doc: Y.Doc): Y.XmlElement {
  const root = doc.getXmlFragment(DOCUMENT_STORE);
  const existing = root.toArray().find(
    (child): child is Y.XmlElement =>
      child instanceof Y.XmlElement && child.nodeName === 'blockGroup',
  );
  if (existing) return existing;
  const group = new Y.XmlElement('blockGroup');
  root.insert(root.length, [group]);
  return group;
}
