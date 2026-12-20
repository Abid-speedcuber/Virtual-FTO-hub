import { applyMove, FACES, normalOf, solvedState } from '../src/puzzle.js';
import { validMove } from '../src/solve-recording.js';

// Render above the usual embed display size so thumbnail scaling smooths diagonals.
export const IMAGE_WIDTH = 1200;
export const IMAGE_HEIGHT = 630;
const stride = IMAGE_WIDTH + 1;
const background = [20, 27, 30];
const body = [18, 25, 28];
const radius = Math.hypot(6, 4.8, 7);
const stickerScale = 0.935;

// Center the CIF front vertex (+X). Screen up lies between +Y and +Z.
function project([x, y, z]) {
  const scale = Math.SQRT1_2 / (radius - x);
  return [(y - z) * scale, -(y + z) * scale];
}

const faces = FACES.map(({ normal }) => {
  const rear = normal[0] < 0;
  const shift = rear
    ? normal.map((sign, axis) => (sign * 1.31) / Math.sqrt(3) - (axis === 0 ? 0.65 : 0))
    : [0, 0, 0];
  const projectFace = (point) => project(point.map((value, axis) => value + shift[axis]));
  const boundary = normal.map((sign, axis) =>
    projectFace(normal.map((_, index) => (axis === index ? sign * 2 : 0))),
  );
  return { normal, rear, projectFace, boundary };
});
const extent = Math.max(...faces.flatMap(({ boundary }) => boundary.flat().map(Math.abs)));
const scale = (IMAGE_HEIGHT / 2 - 42) / extent;
const screen = ([x, y]) => [IMAGE_WIDTH / 2 + x * scale, IMAGE_HEIGHT / 2 + y * scale];
const faceIndex = new Map(faces.map((face, index) => [face.normal.join(), index]));
const dim = (color) =>
  color.map((channel, axis) => Math.round(0.6 * channel + 0.4 * background[axis]));

function softenSeamWidths(projected, inset) {
  const [a, b, c] = projected;
  const lengths = [
    Math.hypot(b[0] - c[0], b[1] - c[1]),
    Math.hypot(a[0] - c[0], a[1] - c[1]),
    Math.hypot(a[0] - b[0], a[1] - b[1]),
  ];
  const perimeter = lengths[0] + lengths[1] + lengths[2];
  const area2 = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
  const center = [0, 1].map(
    (axis) => projected.reduce((sum, point, i) => sum + point[axis] * lengths[i], 0) / perimeter,
  );
  const uniformInset = Math.min((2 * perimeter) / (scale * area2), 0.5);
  return projected.map((point, index) => {
    const atJunction = point[0] === 0 && point[1] === 0;
    return point.map((value, axis) => {
      const uniform = value + (center[axis] - value) * uniformInset;
      const edge = inset[index][axis] * 0.88 + uniform * 0.12;
      // Four tips meet at the front vertex. Reduce the exposed backing there.
      return atJunction ? value + (edge - value) * 0.7 : edge;
    });
  });
}

function paint(pixels, triangle, color) {
  const [[ax, ay], [bx, by], [cx, cy]] = triangle.map(screen).sort((a, b) => a[1] - b[1]);
  for (let rowIndex = Math.ceil(ay - 0.5); rowIndex + 0.5 < cy; rowIndex++) {
    const y = rowIndex + 0.5;
    const a = ax + ((cx - ax) * (y - ay)) / (cy - ay);
    const b =
      y < by ? ax + ((bx - ax) * (y - ay)) / (by - ay) : bx + ((cx - bx) * (y - by)) / (cy - by);
    const row = rowIndex * stride + 1;
    pixels.fill(
      color,
      row + Math.ceil(Math.min(a, b) - 0.5),
      row + Math.ceil(Math.max(a, b) - 0.5),
    );
  }
}

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc;
});

function chunk(type, payload) {
  const bytes = new Uint8Array(payload.length + 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, payload.length);
  bytes.set(new TextEncoder().encode(type), 4);
  bytes.set(payload, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < bytes.length - 4; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
  view.setUint32(bytes.length - 4, crc ^ 0xffffffff);
  return bytes;
}

export function hasScramble(data) {
  const moves = data.initial?.scramble;
  return [2, 3, 4].includes(data.size) && Array.isArray(moves) && moves.length <= 600;
}

export async function scrambleImage(data) {
  const { size, initial } = data;
  if (!hasScramble(data) || !initial.scramble.every((move) => validMove(move, size)))
    throw Error('Invalid recorded scramble');
  const stickers = initial.scramble.reduce(applyMove, solvedState(size));
  const pixels = new Uint8Array(stride * IMAGE_HEIGHT);
  const byFace = faces.map(() => []);
  for (const sticker of stickers) {
    byFace[faceIndex.get(normalOf(sticker).join())].push(sticker);
  }
  for (const rear of [true, false]) {
    for (const [index, face] of faces.entries()) {
      if (face.rear !== rear) continue;
      paint(pixels, face.boundary, rear ? 2 : 1);
      for (const { vertices, color } of byFace[index]) {
        // Match the simulator's sticker inset in 3D so perspective narrows the
        // more oblique seams instead of giving them a fixed screen width.
        const center = [0, 1, 2].map(
          (axis) => (vertices[0][axis] + vertices[1][axis] + vertices[2][axis]) / 3,
        );
        const triangle = vertices.map((point) =>
          face.projectFace(
            point.map(
              (value, axis) => ((center[axis] + (value - center[axis]) * stickerScale) * 2) / size,
            ),
          ),
        );
        const outline = rear
          ? triangle
          : softenSeamWidths(
              vertices.map((point) => face.projectFace(point.map((value) => (value * 2) / size))),
              triangle,
            );
        paint(pixels, outline, color + (rear ? 11 : 3));
      }
    }
  }

  // Indexed PNG. The leading byte of each row is the PNG filter type (zero).
  const header = new Uint8Array(13);
  const dimensions = new DataView(header.buffer);
  dimensions.setUint32(0, IMAGE_WIDTH);
  dimensions.setUint32(4, IMAGE_HEIGHT);
  header.set([8, 3], 8);
  const palette = FACES.map(({ name, color }) => {
    const custom = initial.colors?.[name];
    const hex = /^#[0-9a-f]{6}$/i.test(custom ?? '') ? custom : color;
    return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  });
  const colors = Uint8Array.from(
    [background, body, dim(body), ...palette, ...palette.map(dim)].flat(),
  );
  const compressed = new Uint8Array(
    await new Response(
      new Blob([pixels]).stream().pipeThrough(new CompressionStream('deflate')),
    ).arrayBuffer(),
  );
  return new Blob(
    [
      Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
      chunk('IHDR', header),
      chunk('PLTE', colors),
      chunk('IDAT', compressed),
      chunk('IEND', new Uint8Array()),
    ],
    { type: 'image/png' },
  );
}
