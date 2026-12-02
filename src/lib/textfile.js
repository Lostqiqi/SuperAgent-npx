/**
 * 文本解码：UTF-8 -> GBK -> GB18030 依次回退
 * 对齐 Python 版 read_text_file 的编码容错策略，
 * 并复刻 Python open() 的 universal newlines 行为（CRLF/CR -> LF）。
 */
import iconv from 'iconv-lite';

const utf8Strict = new TextDecoder('utf-8', { fatal: true });

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function normalizeEol(text) {
  return text.replace(/\r\n?/g, '\n');
}

/**
 * @param {Buffer} buf 原始字节
 * @returns {{ text: string, encoding: 'utf-8'|'gbk'|'gb18030' }}
 */
export function decodeBufferAuto(buf) {
  // 1) 严格 UTF-8
  try {
    return { text: normalizeEol(stripBom(utf8Strict.decode(buf))), encoding: 'utf-8' };
  } catch {
    /* 不是合法 UTF-8，继续回退 */
  }

  // 2) GBK（Windows 中文系统默认编码）
  const gbk = iconv.decode(buf, 'gbk');
  if (!gbk.includes('\uFFFD')) {
    return { text: normalizeEol(gbk), encoding: 'gbk' };
  }

  // 3) GB18030（GBK 超集，覆盖生僻字）
  return { text: normalizeEol(iconv.decode(buf, 'gb18030')), encoding: 'gb18030' };
}