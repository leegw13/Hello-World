export const MAX_FRAME = 65536;
export function writeFrame(socket, opcode, payload = Buffer.alloc(0)) {
  if (socket.destroyed || socket.writableEnded) return false;
  if (payload.length > MAX_FRAME || socket.writableLength > MAX_FRAME * 4) { socket.destroy(); return false; }
  const header = Buffer.alloc(payload.length < 126 ? 2 : payload.length <= 65535 ? 4 : 10);
  header[0] = 0x80 | opcode;
  if (header.length === 2) header[1] = payload.length;
  else if (header.length === 4) { header[1] = 126; header.writeUInt16BE(payload.length, 2); }
  else { header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2); }
  return socket.write(Buffer.concat([header, payload]));
}
export const sendJson = (socket, data) => writeFrame(socket, 1, Buffer.from(JSON.stringify(data)));
export function receiveFrames(socket, onFrame, head = Buffer.alloc(0)) {
  let buffer = Buffer.alloc(0);
  const close = code => { const bytes = Buffer.alloc(2); bytes.writeUInt16BE(code); writeFrame(socket, 8, bytes); socket.end(); };
  function consume(data) {
    // At most one incomplete capped frame retained; data may contain many frames.
    for (let offset = 0; offset < data.length; offset += MAX_FRAME) {
      buffer = Buffer.concat([buffer, data.subarray(offset, offset + MAX_FRAME)]);
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 15, indicator = buffer[1] & 127;
        if (!(buffer[0] & 128) || buffer[0] & 112 || !(buffer[1] & 128) || ![1, 2, 8, 9, 10].includes(opcode)) return close(1002);
        const extended = indicator === 126 ? 2 : indicator === 127 ? 8 : 0;
        if (buffer.length < 2 + extended) break;
        const length = indicator === 127 ? buffer.readBigUInt64BE(2) : BigInt(indicator === 126 ? buffer.readUInt16BE(2) : indicator);
        if (length > BigInt(MAX_FRAME)) return close(1009);
        if (opcode >= 8 && (length > 125n || (opcode === 8 && length === 1n))) return close(1002);
        const payloadOffset = 6 + extended, size = Number(length);
        if (buffer.length < payloadOffset + size) break;
        const mask = buffer.subarray(2 + extended, payloadOffset), payload = Buffer.from(buffer.subarray(payloadOffset, payloadOffset + size));
        for (let i = 0; i < size; i++) payload[i] ^= mask[i % 4];
        buffer = buffer.subarray(payloadOffset + size);
        onFrame(opcode, payload);
        if (socket.destroyed || socket.writableEnded) return;
      }
    }
  }
  socket.on('data', consume);
  if (head.length) consume(head);
}
