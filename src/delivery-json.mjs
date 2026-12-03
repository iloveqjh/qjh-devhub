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
  const blocks = [...source.matchAll(/^([ \t]*\x60{3}[ \t]*([^\r\n\x60]*)\r?\n)([\s\S]*?)^[ \t]*\x60{3}[ \t]*\r?$/gm)]
    .filter(([, , tag, content]) => tag.trim().toLowerCase() === 'json' || (!tag.trim() && /^\s*[\[{]/.test(content)));
  if (blocks.length > 1) throw new SyntaxError('找到多份 JSON。请只复制本次交付报告的代码块，再保存。');
  const [block] = blocks;
  const fence = /^(\s*\x60{3}(?:json)?)([\s\S]*?)\x60{3}\s*$/i.exec(source);
  // Keep duplicate-field diagnostics aligned with the pasted text.
  const json = block ? source.slice(0, block.index + block[1].length).replace(/[^\r\n]/g, ' ') + block[3]
    : fence ? fence[1].replace(/[^\r\n]/g, ' ') + fence[2] : source;
  let value;
  try {
    value = JSON.parse(json.trim());
  } catch {
    throw new SyntaxError('没有找到交付报告。如果手里有成品，点「添加成品文件」。若只有普通回复，可以让 AI 按格式重发。');
  }
  checkDeliveryFields(json);
  return value;
}
