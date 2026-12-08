/**
 * Lightweight zero-dependency ONNX ModelProto metadata_props parser.
 * Extracts key-value pairs from field 14 (StringStringEntryProto) of ModelProto.
 */

const textDecoder = new TextDecoder('utf-8');

function readVarint(bytes, state) {
  let result = 0;
  let shift = 0;
  while (state.pos < bytes.length) {
    const b = bytes[state.pos++];
    result += (b & 0x7f) * (2 ** shift);
    if ((b & 0x80) === 0) return result;
    shift += 7;
    if (shift > 53) {
      throw new Error('Protobuf varint overflow');
    }
  }
  throw new Error('Unexpected EOF reading varint');
}

function skipField(bytes, wireType, state) {
  switch (wireType) {
    case 0: // Varint
      readVarint(bytes, state);
      break;
    case 1: // 64-bit
      state.pos += 8;
      break;
    case 2: { // Length-delimited
      const len = readVarint(bytes, state);
      state.pos += len;
      break;
    }
    case 5: // 32-bit
      state.pos += 4;
      break;
    default:
      throw new Error(`Unsupported protobuf wire type: ${wireType}`);
  }
}

function parseStringStringEntry(bytes, start, end) {
  const state = { pos: start };
  let key = '';
  let value = '';
  while (state.pos < end) {
    const tag = readVarint(bytes, state);
    const fieldNumber = tag >>> 3;
    const wireType = tag & 0x07;
    if (wireType === 2 && (fieldNumber === 1 || fieldNumber === 2)) {
      const len = readVarint(bytes, state);
      const str = textDecoder.decode(bytes.subarray(state.pos, state.pos + len));
      state.pos += len;
      if (fieldNumber === 1) key = str;
      else value = str;
    } else {
      skipField(bytes, wireType, state);
    }
  }
  return { key, value };
}

export function parseOnnxMetadata(arrayBuffer) {
  const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  const state = { pos: 0 };
  const metadata = Object.create(null);

  while (state.pos < bytes.length) {
    const tag = readVarint(bytes, state);
    const fieldNumber = tag >>> 3;
    const wireType = tag & 0x07;

    if (fieldNumber === 14 && wireType === 2) {
      const len = readVarint(bytes, state);
      const entryEnd = state.pos + len;
      const { key, value } = parseStringStringEntry(bytes, state.pos, entryEnd);
      state.pos = entryEnd;
      if (key) {
        metadata[key] = value;
      }
    } else {
      skipField(bytes, wireType, state);
    }
  }

  return metadata;
}

export function decodeBase64Float32(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
}

export function parseFloatCsv(str) {
  if (!str) return new Float32Array(0);
  const parts = str.split(',');
  const out = new Float32Array(parts.length);
  for (let i = 0; i < parts.length; i++) {
    out[i] = Number.parseFloat(parts[i]);
  }
  return out;
}
