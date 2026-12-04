/**
 * utf8 — byte-level text helpers shared by every transport that reads a file.
 *
 * Both the shell path (`ssh2/remotefs.ts`) and the remote file service
 * (`fileservice/daemon.ts`) cap a read with a BYTE count and then decode the
 * result as UTF-8. A byte count knows nothing about character boundaries, so
 * the last character of a capped read can be cut in half. Decoding that
 * fragment verbatim yields a trailing U+FFFD — mojibake the caller would take
 * for real file content, which is worse than a plain truncation because
 * nothing about it looks wrong.
 *
 * This lives in one module on purpose: the two transports must trim exactly
 * the same amount, or a read would differ depending on which transport the
 * host happened to get.
 */

/**
 * Drop a trailing multi-byte UTF-8 sequence that the terminating byte cut in
 * half. Only ever removes the incomplete tail — a complete final character is
 * left alone, and an ASCII final byte is proof the cut landed on a boundary.
 */
export function trimPartialUtf8Tail(buf: Buffer): Buffer {
  // A UTF-8 sequence is at most 4 bytes, so a cut character's lead byte is
  // within the last 3 positions. Walk back no further than that.
  for (let back = 1; back <= 3 && back <= buf.length; back += 1) {
    const byte = buf[buf.length - back];
    if ((byte & 0x80) === 0) return buf; // ASCII: the cut fell on a boundary
    if ((byte & 0xc0) === 0xc0) {
      // A lead byte this close to the end starts a sequence that runs off the
      // buffer unless every byte it promised is already here.
      const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2;
      return buf.length - back + need <= buf.length ? buf : buf.subarray(0, buf.length - back);
    }
    // Else a continuation byte (0b10xxxxxx): keep walking back to its lead.
  }
  return buf;
}
