const fs = require('fs');

const SCALAR_SIZES = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };

/**
 * Fast, streaming-offset GGUF v2/v3 metadata header reader.
 * Seeks past large tokenizer arrays without allocating them in RAM,
 * extracting architecture, true max context length, layer count, and chat_template.
 */
function readGgufMetadata(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const fileSize = stat.size;
    let pos = 0;
    const small = Buffer.alloc(16);

    function readBytes(n) {
      if (pos + n > fileSize) throw new Error('EOF');
      const b = n <= 16 ? small : Buffer.allocUnsafe(n);
      const got = fs.readSync(fd, b, 0, n, pos);
      if (got < n) throw new Error('EOF');
      pos += n;
      return b;
    }

    function readU32() { return readBytes(4).readUInt32LE(0); }
    function readI32() { return readBytes(4).readInt32LE(0); }
    function readF32() { return readBytes(4).readFloatLE(0); }
    function readU64() { return Number(readBytes(8).readBigUInt64LE(0)); }

    function readStr(maxBytes = 256 * 1024) {
      const len = readU64();
      if (len < 0 || pos + len > fileSize) throw new Error('EOF');
      if (len > maxBytes) {
        pos += len;
        return '';
      }
      if (len === 0) return '';
      const b = Buffer.allocUnsafe(len);
      fs.readSync(fd, b, 0, len, pos);
      pos += len;
      return b.toString('utf8');
    }

    function skipStr() {
      const len = readU64();
      if (len < 0 || pos + len > fileSize) throw new Error('EOF');
      pos += len;
    }

    function skipValue(t) {
      if (t in SCALAR_SIZES) { pos += SCALAR_SIZES[t]; return; }
      if (t === 8) { skipStr(); return; }
      if (t === 9) {
        const elemType = readU32();
        const count = readU64();
        if (elemType in SCALAR_SIZES) {
          pos += count * SCALAR_SIZES[elemType];
          return;
        }
        // Fast bulk-skip for huge string arrays (e.g. tokenizer.ggml.tokens with 150K entries)
        if (elemType === 8) {
          // Read in 64KB chunks to walk length-prefixed strings ultra-fast
          const CHUNK = 65536;
          let buf = Buffer.allocUnsafe(CHUNK);
          let bufStart = pos;
          let bufLen = fs.readSync(fd, buf, 0, Math.min(CHUNK, fileSize - pos), pos);
          for (let i = 0; i < count; i++) {
            if (pos - bufStart + 8 > bufLen) {
              bufStart = pos;
              bufLen = fs.readSync(fd, buf, 0, Math.min(CHUNK, fileSize - pos), pos);
              if (bufLen < 8) throw new Error('EOF');
            }
            const sLen = Number(buf.readBigUInt64LE(pos - bufStart));
            pos += 8 + sLen;
          }
          return;
        }
        for (let i = 0; i < count; i++) skipValue(elemType);
        return;
      }
      throw new Error('Unknown GGUF type ' + t);
    }

    function readValue(t) {
      if (t === 4) return readU32();
      if (t === 5) return readI32();
      if (t === 6) return readF32();
      if (t === 7) return readBytes(1)[0] !== 0;
      if (t === 8) return readStr();
      if (t === 10) return readU64();
      skipValue(t);
      return undefined;
    }

    const magic = readBytes(4).toString('ascii', 0, 4);
    if (magic !== 'GGUF') return null;
    const version = readU32();
    const tensorCount = readU64();
    const kvCount = readU64();

    const meta = {};
    const wantKeys = new Set([
      'general.architecture',
      'general.name',
      'general.size_label',
      'tokenizer.chat_template'
    ]);

    for (let i = 0; i < kvCount; i++) {
      let key, t;
      try {
        key = readStr(1024);
        t = readU32();
        if (
          wantKeys.has(key) ||
          key.endsWith('.context_length') ||
          key.endsWith('.block_count') ||
          key.startsWith('tokenizer.chat_template.') ||
          key.includes('vision')
        ) {
          meta[key] = readValue(t);
        } else {
          skipValue(t);
        }
      } catch {
        break;
      }
    }

    const arch = String(meta['general.architecture'] || '');
    const allTemplates = Object.keys(meta)
      .filter((k) => k.startsWith('tokenizer.chat_template'))
      .map((k) => String(meta[k] || ''))
      .join('\n');

    const lowerName = (filePath + ' ' + String(meta['general.name'] || '') + ' ' + arch).toLowerCase();

    const supportsTools =
      /\btools\b|tool_call|tool_calls|<\|call:|<tool_call>|functions|\[TOOL_CALLS\]/i.test(allTemplates) ||
      /qwen3|gemma-?4|gpt-?oss|llama-?3\.[123]/i.test(lowerName);

    const hasTemplateThink = /<think>|enable_thinking|<\|thought\|>|reasoning_content|channel\|>analysis|<thought>/i.test(allTemplates);
    const isNonThinkingInstruct = /instruct-2507/i.test(lowerName) && !hasTemplateThink;
    const supportsThinking =
      !isNonThinkingInstruct &&
      (hasTemplateThink || /qwen3\.6|gpt-?oss|deepseek-?r1|qwq|thinking|reason|gemma-?4/i.test(lowerName));

    const embeddedVision =
      Object.keys(meta).some((k) => k.includes('vision')) ||
      /<image>|image_soft_token|<\|vision_start\|>|<\|image\|>/i.test(allTemplates);

    return {
      version,
      tensorCount,
      arch,
      displayName: String(meta['general.name'] || ''),
      sizeLabel: String(meta['general.size_label'] || ''),
      maxContextLength: Number(meta[`${arch}.context_length`]) || 0,
      blockCount: Number(meta[`${arch}.block_count`]) || 0,
      hasChatTemplate: allTemplates.length > 0,
      capabilities: {
        tools: supportsTools,
        thinking: supportsThinking,
        vision: embeddedVision
      }
    };
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { readGgufMetadata };

if (require.main === module) {
  for (const arg of process.argv.slice(2)) {
    const t0 = Date.now();
    const info = readGgufMetadata(arg);
    console.log(arg.split(/[\\/]/).pop(), `(${Date.now() - t0}ms) =>`, JSON.stringify(info));
  }
}
