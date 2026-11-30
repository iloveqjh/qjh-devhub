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
  const fence = /^(\s*\x60{3}(?:json)?)([\s\S]*?)\x60{3}\s*$/i.exec(source);
  // Keep line and column numbers aligned with the editable text, including a Markdown fence.
  const json = fence ? fence[1].replace(/[^\r\n]/g, ' ') + fence[2] : source;
  let value;
  try {
    value = JSON.parse(json.trim());
  } catch {
    throw new SyntaxError('读不到交付报告。请粘贴 AI 返回的完整 JSON，或选择报告文件。');
  }
  checkDeliveryFields(json);
  return value;
}
