const canvas = document.querySelector('#route');
const ctx = canvas.getContext('2d');
let zoom = 1;
let model;
let width, height;

// The demo follows a stylized street grid. Live mode plots only actual coordinates.
const demoPath = [
  [0.16, 0.65],
  [0.29, 0.65],
  [0.29, 0.48],
  [0.48, 0.48],
  [0.48, 0.35],
  [0.7, 0.35],
  [0.7, 0.24],
  [0.83, 0.24],
];
const ink = '#183c32';
const red = '#e6422b';

function line(points, color, size) {
  ctx.beginPath();
  for (const [x, y] of points) ctx.lineTo(x, y);
  ctx.strokeStyle = color;
  ctx.lineWidth = size;
  ctx.lineJoin = ctx.lineCap = 'round';
  ctx.stroke();
}

function circle(x, y, r, color) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
}

function rect(x, y, w, h, r, color) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  ctx.fill();
}

function streetMap() {
  ctx.fillStyle = '#eeece2';
  ctx.fillRect(-width, -height, 3 * width, 3 * height);
  const xs = [-0.1, 0.05, 0.16, 0.29, 0.38, 0.48, 0.59, 0.7, 0.83, 0.95, 1.1];
  const ys = [-0.1, 0.09, 0.24, 0.35, 0.48, 0.65, 0.77, 0.91, 1.1];
  for (let i = 0; i < xs.length - 1; i++) {
    for (let j = 0; j < ys.length - 1; j++) {
      const x = xs[i] * width + 7,
        y = ys[j] * height + 7;
      const w = (xs[i + 1] - xs[i]) * width - 14,
        h = (ys[j + 1] - ys[j]) * height - 14;
      const park =
        (i === 2 && j === 1) || (i === 7 && j === 4) || (i === 1 && j === 4) || (i === 8 && j === 5);
      if (park) {
        rect(x, y, w, h, 6, '#beddb7');
        line(
          [
            [x + 3, y + h * 0.7],
            [x + w * 0.6, y + h * 0.4],
            [x + w * 0.6, y + 2],
          ],
          '#f1f1d8',
          3,
        );
        for (let n = 0; n < 7; n++) {
          circle(
            x + 5 + ((w - 10) * ((n * 31) % 19)) / 19,
            y + 6 + ((h - 12) * ((n * 9) % 17)) / 17,
            4,
            '#94c69a',
          );
        }
      } else {
        const shade = (i + j) % 3 === 0 ? '#e4dfd0' : '#e6e2d9';
        rect(x, y, w * 0.44, h * 0.75, 4, shade);
        rect(x + w * 0.52, y + h * 0.17, w * 0.48, h * 0.83, 4, shade);
      }
    }
  }
  for (const x of xs)
    line(
      [
        [width * x, -height],
        [width * x, 2 * height],
      ],
      '#fffefa',
      8,
    );
  for (const y of ys)
    line(
      [
        [-width, height * y],
        [2 * width, height * y],
      ],
      '#fffefa',
      8,
    );
  line(
    [
      [-20, height * 0.4],
      [width * 0.58, -20],
    ],
    '#fffefa',
    16,
  );
  line(
    [
      [width * 0.52, height * 1.1],
      [width * 1.1, height * 0.39],
    ],
    '#fffefa',
    15,
  );
  ctx.beginPath();
  ctx.moveTo(width * 0.69, -height * 0.1);
  ctx.bezierCurveTo(width * 0.8, height * 0.17, width * 0.4, height * 0.53, width * 0.6, height * 1.2);
  for (const [size, color] of [
    [48, '#c6e1ba'],
    [34, '#a8dbea'],
  ]) {
    ctx.lineWidth = size;
    ctx.strokeStyle = color;
    ctx.stroke();
  }
  for (const y of [0.09, 0.35, 0.65, 0.91]) {
    line(
      [
        [width * 0.48, height * y],
        [width * 0.83, height * y],
      ],
      '#fffefa',
      14,
    );
  }
  if (width > 500) {
    ctx.font = '600 11px Segoe UI, sans-serif';
    ctx.fillStyle = '#747d71';
    ctx.textAlign = 'center';
    ctx.fillText('NORTH MARKET', width * 0.28, height * 0.22);
    ctx.fillText('RIVERSIDE', width * 0.74, height * 0.6);
  }
}

function pin([x, y], home) {
  const color = home ? ink : red;
  const label = home ? 'You' : 'Kitchen';
  circle(x, y, 20, 'white');
  circle(x, y, 17, color);
  if (home) {
    line(
      [
        [x - 9, y],
        [x, y - 8],
        [x + 9, y],
      ],
      'white',
      2.5,
    );
    rect(x - 6, y - 1, 12, 9, 1, 'white');
    rect(x - 1.5, y + 3, 3, 5, 0, color);
  } else {
    rect(x - 8, y - 5, 16, 13, 2, 'white');
    rect(x - 10, y - 8, 20, 5, 2, 'white');
    rect(x - 4, y + 1, 8, 7, 1, color);
  }
  const offset = home ? 32 : -35;
  ctx.textAlign = 'center';
  ctx.font = 'bold 13px Segoe UI, sans-serif';
  ctx.lineWidth = 4;
  ctx.strokeStyle = '#fffefa';
  ctx.strokeText(label, x, y + offset + 4);
  ctx.fillStyle = ink;
  ctx.fillText(label, x, y + offset + 4);
}

function courier([x, y]) {
  ctx.save();
  ctx.translate(x, y);
  circle(0, 0, 39, '#f1553226');
  ctx.shadowBlur = 12;
  ctx.shadowColor = '#183c3244';
  circle(0, 0, 26, 'white');
  ctx.shadowBlur = 0;
  for (const dx of [-11, 11]) {
    circle(dx, 8, 5.5, ink);
    circle(dx, 8, 2, 'white');
  }
  line(
    [
      [-12, 4],
      [-6, 0],
      [1, 6],
      [6, 6],
      [10, -5],
      [6, -5],
    ],
    ink,
    3,
  );
  rect(-17, -9, 11, 10, 2, red);
  line(
    [
      [-4, 0],
      [-1, -8],
      [5, -4],
      [8, -4],
    ],
    ink,
    4,
  );
  circle(0, -13, 5, red);
  rect(2, -14, 5, 2, 1, ink);
  ctx.restore();
}

function liveRoute(order) {
  const { pickup, delivery_location: drop, location } = order;
  const points = [pickup, location, drop].filter(Boolean);
  const scale = Math.cos((pickup.lat * Math.PI) / 180);
  const lats = points.map((p) => p.lat);
  const lngs = points.map((p) => p.lng * scale);
  const minX = Math.min(...lngs),
    maxX = Math.max(...lngs);
  const minY = Math.min(...lats),
    maxY = Math.max(...lats);
  const unit = Math.min(
    (width * 0.65) / Math.max(0.0001, maxX - minX),
    (height * 0.43) / Math.max(0.0001, maxY - minY),
  );
  const project = (p) => [
    width * 0.5 + (p.lng * scale - (minX + maxX) / 2) * unit,
    height * 0.46 - (p.lat - (minY + maxY) / 2) * unit,
  ];
  return { path: points.map(project), rider: location && project(location) };
}

function draw() {
  if (!model) return;
  const ratio = window.devicePixelRatio || 1;
  width = canvas.clientWidth;
  height = canvas.clientHeight;
  canvas.width = width * ratio;
  canvas.height = height * ratio;
  ctx.scale(ratio, ratio);
  const demo = model.progress != null;
  const route = demo ? { path: demoPath.map(([x, y]) => [x * width, y * height]) } : liveRoute(model);
  const path = route.path;
  let split = 1;
  if (demo) {
    const fraction = model.progress * (path.length - 1);
    const i = Math.min(Math.floor(fraction), path.length - 2);
    route.rider = path[i].map((v, k) => v + (path[i + 1][k] - v) * (fraction - i));
    split = i + 1;
  }
  const [cx, cy] = route.rider || [width / 2, height * 0.45];
  ctx.translate(cx, cy);
  ctx.scale(zoom, zoom);
  ctx.translate(-cx, -cy);
  if (demo) streetMap();
  else {
    ctx.fillStyle = '#eef2e9';
    ctx.fillRect(-width, -height, width * 3, height * 3);
    for (let x = -width; x < 2 * width; x += 20) {
      for (let y = -height; y < 2 * height; y += 20) circle(x, y, 1.2, '#cdd8ca');
    }
  }
  line(path, 'white', 12);
  if (route.rider && model.status === 'PICKED_UP') {
    line([...path.slice(0, split), route.rider], ink, 6);
    line([route.rider, ...path.slice(split)], red, 6);
  } else if (route.rider) {
    line([route.rider, path[0], path.at(-1)], red, 6);
  } else {
    ctx.setLineDash([7, 8]);
    line(path, ink, 4);
    ctx.setLineDash([]);
  }
  pin(path[0], false);
  pin(path.at(-1), true);
  if (route.rider) courier(route.rider);
}

export function renderMap(state) {
  model = state;
  draw();
}

document.querySelector('#plus').onclick = () => {
  zoom = Math.min(2, zoom + 0.25);
  draw();
};
document.querySelector('#minus').onclick = () => {
  zoom = Math.max(1, zoom - 0.25);
  draw();
};
document.querySelector('#center').onclick = () => {
  zoom = 1;
  draw();
};
new ResizeObserver(draw).observe(canvas);
