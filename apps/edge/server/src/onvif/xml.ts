import { SaxesParser } from 'saxes';

export const SOAP = 'http://www.w3.org/2003/05/soap-envelope';
const SOAP11 = 'http://schemas.xmlsoap.org/soap/envelope/';
export const SCHEMA = 'http://www.onvif.org/ver10/schema';
const ONVIF_ERROR = 'http://www.onvif.org/ver10/error';
export const MAX_XML_BYTES = 256 * 1024;

export interface Element {
  name: string;
  namespace: string;
  token?: string;
  text: string;
  valueNamespace?: string;
  children: Element[];
}

/** 解析设备报文并提取正文。 */
export function soapBody(xml: string) {
  if (Buffer.byteLength(xml) > MAX_XML_BYTES) return;
  const stack: Element[] = [];
  let root: Element | undefined;
  let count = 0;
  const parser = new SaxesParser({ xmlns: true });

  parser.on('doctype', /** 拒绝不支持的文档类型。 */ () => { throw new Error('Unexpected XML doctype'); });
  parser.on('opentag', /** 检查层数和节点数量后压栈。 */ tag => {
    if (++count > 8192 || stack.length >= 40) throw new Error('SOAP structure exceeds limit');
    const node: Element = {
      name: tag.local, namespace: tag.uri, token: tag.attributes.token?.value, text: '', children: [],
    };
    const parent = stack.at(-1);
    if (parent) parent.children.push(node);
    else root = node;
    stack.push(node);
  });
  parser.on('closetag', /** 关闭节点并恢复父节点。 */ () => {
    const node = stack.pop();
    if (node?.name !== 'Value' && node?.name !== 'faultcode') return;
    // SOAP 故障码包含命名空间，不能只根据前缀判断设备认证错误。
    const qname = /^(?:([^:\s]+):)?[^:\s]+$/.exec(node.text.trim());
    if (qname) node.valueNamespace = parser.resolve(qname[1] ?? '');
  });
  /** 将解析结果添加到当前节点。 */
  function append(text: string) {
    const node = stack.at(-1);
    if (node) node.text += text;
  }
  parser.on('text', append);
  parser.on('cdata', append);
  try {
    parser.write(xml).close();
  } catch {
    return;
  }
  if (root?.name === 'Envelope' && [SOAP, SOAP11].includes(root.namespace)) {
    return child(root, 'Body', root.namespace);
  }
}

/** 按名称查找直接子节点。 */
export function child(node: Element | undefined, name: string, namespace?: string) {
  return node?.children.find(child => child.name === name && (namespace === undefined || child.namespace === namespace));
}

/** 格式化指标值，处理缺失样本。 */
export function value(node: Element | undefined, name: string) {
  return child(node, name)?.text.trim() || undefined;
}

/** 转义 XML 文本中的保留字符。 */
export function escapeXml(value: string) {
  const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
  return value.replace(/[&<>"']/g, char => entities[char]!);
}

/** 判断设备报文是否表示认证失败。 */
export function authFault(body: Element | undefined, onvifOnly = false) {
  const fault = body && child(body, 'Fault', body.namespace);
  if (!fault) return false;
  // 设备可能通过 SOAP 子码或 SOAP 1.1 故障码报告认证异常。
  const codes = [child(fault, 'faultcode')];
  for (let code = child(fault, 'Code'); code; code = child(code, 'Subcode')) {
    codes.push(child(code, 'Value'));
  }
  return codes.some(/** 检查故障码是否指向认证失败。 */ code => code && (!onvifOnly || code.valueNamespace === ONVIF_ERROR) &&
    /(?:^|:)(NotAuthorized|FailedAuthentication|InvalidSecurity|MessageExpired)$/i.test(code.text.trim()));
}
