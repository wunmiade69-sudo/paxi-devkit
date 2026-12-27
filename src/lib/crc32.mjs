const CRC32_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  CRC32_TABLE[index] = value >>> 0;
}

/**
 * Continue a standard ZIP CRC-32 calculation.
 * Pass 0xffffffff as the initial value and XOR the result with 0xffffffff at the end.
 */
export function crc32Update(crc, buffer) {
  let value = crc;
  for (let index = 0; index < buffer.length; index += 1) {
    value = CRC32_TABLE[(value ^ buffer[index]) & 0xff] ^ (value >>> 8);
  }
  return value >>> 0;
}
