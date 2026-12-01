// Call after the native or HTTP JSON parser has validated the syntax. Braces and
// colons inside strings are consumed as one token, and each object owns its keys.
export function checkDeliveryFields(source) {
  const objects = [];
  const tokens = /("(?:[^"\\]|\\.)*")([ \t\r\n]*:)?|[{}]/g;
  for (const match of source.matchAll(tokens)) {
    const [token, quotedKey, colon] = match;
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (colon) {
      const key = JSON.parse(quotedKey);
      const fields = objects.at(-1);
      if (fields.has(key)) {
        const lines = source.slice(0, match.index).split(/\r\n|[\r\n]/);
        const label = key.length <= 48 ? key : key.slice(0, 48) + '…';
        const message = '第 ' + lines.length + ' 行、第 ' + (lines.at(-1).length + 1) +
          ' 列的字段 ' + JSON.stringify(label) + ' 重复，请保留一项。';
        throw Object.assign(new SyntaxError(message), { statusCode: 400 });
      }
      fields.add(key);
    }
  }
}

export function parseManualDelivery(source) {
  const blocks = [...source.matchAll(/^([ \t]*\x60{3}json[ \t]*\r?\n)([\s\S]*?)^[ \t]*\x60{3}[ \t]*\r?$/gim)];
  if (blocks.length > 1) throw new SyntaxError('找到多份 JSON。请只复制本次交付报告的代码块，再保存。');
  const [block] = blocks;
  const fence = /^(\s*\x60{3}(?:json)?)([\s\S]*?)\x60{3}\s*$/i.exec(source);
  // Keep duplicate-field diagnostics aligned with the pasted text.
  const json = block ? source.slice(0, block.index + block[1].length).replace(/[^\r\n]/g, ' ') + block[2]
    : fence ? fence[1].replace(/[^\r\n]/g, ' ') + fence[2] : source;
  let value;
  try {
    value = JSON.parse(json.trim());
  } catch {
    throw new SyntaxError('读不到交付报告。请用 AI 回复中报告代码块的复制按钮，或选择报告文件。');
  }
  checkDeliveryFields(json);
  return value;
}
