// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// A share link ends in `#scene=` and the scene, compressed with raw deflate and encoded as
// base64url. The scene is a little-endian u32 with the length of a JSON header, the header, and
// then the bytes of each image that the header lists, in order.

export const SCENE_VERSION = 1;

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text) {
  return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}

async function pipe(blob, stream) {
  return new Uint8Array(await new Response(blob.stream().pipeThrough(stream)).arrayBuffer());
}

/** Encodes `scene` and the image `files` (`{ id, name, blob }`) that it draws. */
export async function encodeScene(scene, files) {
  const header = new TextEncoder().encode(JSON.stringify({
    ...scene,
    images: files.map(({ id, name, blob }) => ({ id, name, type: blob.type, size: blob.size })),
  }));
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, header.length, true);
  const blob = new Blob([length, header, ...files.map((file) => file.blob)]);
  return toBase64Url(await pipe(blob, new CompressionStream('deflate-raw')));
}

export async function decodeScene(encoded) {
  const bytes = await pipe(new Blob([fromBase64Url(encoded)]), new DecompressionStream('deflate-raw'));
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
  const scene = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + length)));
  if (scene.v !== SCENE_VERSION || typeof scene.code !== 'string') throw new Error('unsupported scene');
  let offset = 4 + length;
  const images = [];
  for (const { id, name, type, size } of Array.isArray(scene.images) ? scene.images : []) {
    const valid = Number.isSafeInteger(id) && id > 0 && Number.isSafeInteger(size) && size >= 0;
    if (!valid || offset + size > bytes.length) throw new Error('damaged image');
    const blob = new Blob([bytes.subarray(offset, offset + size)], { type: String(type) });
    images.push({ id, name: String(name), blob });
    offset += size;
  }
  return { ...scene, images };
}
