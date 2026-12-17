// The control points are laid out in the reference composition's coordinates.
// They are mapped to the sketch once, then varied per run and deformed slowly.
const HIGHWAY_LAYOUT = [
  { points: [[-130, 151], [363, -124], [628, 533], [1120, 204]], width: 165, light: 0.04, level: 0 },
  { points: [[-150, 660], [310, 582], [406, 51], [987, -104]], width: 185, light: -0.03, level: 1 },
  { points: [[-135, 349], [300, 73], [734, 186], [1125, 468]], width: 132, light: 0.01, level: 2 },
  { points: [[80, -138], [149, 500], [661, 272], [853, 743]], width: 198, light: 0.06, level: 3 },
  { points: [[-150, 531], [453, 807], [524, 66], [1115, 81]], width: 147, light: 0.02, level: 4 },
  { points: [[-135, 503], [234, 454], [281, -40], [697, -125]], width: 139, light: -0.10, level: -1 },
  { points: [[-150, 59], [247, 307], [571, 437], [1118, 494]], width: 134, light: -0.12, level: -2 },
];

const ROAD_SAMPLES = 176;
const ROAD_GEOMETRY_INTERVAL = 0.25;
const ROAD_GRID_SPACING = 43;

function createHighways() {
  const count = Math.min(HIGHWAY_LAYOUT.length, Math.max(1, Math.round(CONFIG.roadCount)));
  return HIGHWAY_LAYOUT.slice(0, count)
    .map((layout) => new Highway(layout))
    .sort((a, b) => a.level - b.level);
}

class Highway {
  constructor(layout) {
    const scaleX = CONFIG.width / 963;
    const scaleY = CONFIG.height / 597;
    this.points = layout.points.map(([x, y]) => [
      (x - 6) * scaleX + random(-23, 23),
      (y - 8) * scaleY + random(-17, 17),
    ]);
    this.xPoints = new Float64Array(4);
    this.yPoints = new Float64Array(4);

    this.seed = random(80, 8000);
    this.level = layout.level + random(-0.59, 0.59);
    this.light = layout.light + random(-0.012, 0.012);
    const [minWidth, maxWidth] = CONFIG.roadWidth;
    this.width = Math.min(maxWidth, Math.max(minWidth, layout.width * random(0.95, 1.06)));
    this.length = 0;

    const laneDirection = random() < 0.5 ? -1 : 1;
    this.lanes = Array.from({ length: 4 }, (_, index) => ({
      offset: ((index + 0.5) / 4 - 0.5) * this.width,
      direction: index < 2 ? laneDirection : -laneDirection,
      vehicles: [],
    }));

    this.centerX = new Float64Array(ROAD_SAMPLES + 1);
    this.centerY = new Float64Array(ROAD_SAMPLES + 1);
    this.normalX = new Float64Array(ROAD_SAMPLES + 1);
    this.normalY = new Float64Array(ROAD_SAMPLES + 1);
    this.distances = new Float64Array(ROAD_SAMPLES + 1);
    this.samplePoint = {};
    this.nextGeometryTime = 0;
    this.paintDirty = true;
  }

  updateGeometry(time) {
    if (time < this.nextGeometryTime) return;
    // Stagger cache repaints after the initial frame so they do not land together.
    const firstInterval = ROAD_GEOMETRY_INTERVAL * (0.2 + 0.8 * (this.seed % 1));
    this.nextGeometryTime = time + (this.length === 0 ? firstInterval : ROAD_GEOMETRY_INTERVAL);

    for (let i = 0; i < this.points.length; i++) {
      const phase = this.seed + i * 4.5;
      const [x, y] = this.points[i];
      this.xPoints[i] = x + (noise(phase, time * 0.026) - 0.5) * 18;
      this.yPoints[i] = y + (noise(phase + 29, time * 0.026) - 0.5) * 18;
    }

    const point = this.samplePoint;
    for (let i = 0; i <= ROAD_SAMPLES; i++) {
      this.pointAtParameter(i / ROAD_SAMPLES, 0, point);
      this.centerX[i] = point.x;
      this.centerY[i] = point.y;
      this.normalX[i] = point.normalX;
      this.normalY[i] = point.normalY;
      if (i > 0) {
        this.distances[i] = this.distances[i - 1] + Math.hypot(
          point.x - this.centerX[i - 1],
          point.y - this.centerY[i - 1],
        );
      }
    }
    this.length = this.distances[ROAD_SAMPLES];
    this.buildPaths();
    this.paintDirty = true;
  }

  pointAtParameter(t, offset, result) {
    const x = this.xPoints;
    const y = this.yPoints;
    const dx = bezierTangent(x[0], x[1], x[2], x[3], t);
    const dy = bezierTangent(y[0], y[1], y[2], y[3], t);
    const inverseLength = 1 / Math.hypot(dx, dy);
    result.normalX = -dy * inverseLength;
    result.normalY = dx * inverseLength;
    result.x = bezierPoint(x[0], x[1], x[2], x[3], t) + result.normalX * offset;
    result.y = bezierPoint(y[0], y[1], y[2], y[3], t) + result.normalY * offset;
    result.angle = Math.atan2(dy, dx);
    return result;
  }

  pointAtDistance(distance, offset, result) {
    const target = Math.min(this.length, Math.max(0, distance));
    let start = 0;
    let end = ROAD_SAMPLES;
    while (end - start > 1) {
      const middle = (start + end) >> 1;
      if (this.distances[middle] <= target) start = middle;
      else end = middle;
    }
    const between = (target - this.distances[start]) / (this.distances[end] - this.distances[start]);
    return this.pointAtParameter((start + between) / ROAD_SAMPLES, offset, result);
  }

  appendOffset(path, offset, reverse = false, connect = false) {
    for (let i = 0; i <= ROAD_SAMPLES; i++) {
      const index = reverse ? ROAD_SAMPLES - i : i;
      const x = this.centerX[index] + this.normalX[index] * offset;
      const y = this.centerY[index] + this.normalY[index] * offset;
      if (i === 0 && !connect) path.moveTo(x, y);
      else path.lineTo(x, y);
    }
  }

  buildPaths() {
    const half = this.width / 2;
    this.ribbon = new Path2D();
    this.appendOffset(this.ribbon, -half);
    this.appendOffset(this.ribbon, half, true, true);
    this.ribbon.closePath();

    this.nearEdge = new Path2D();
    this.farEdge = new Path2D();
    this.appendOffset(this.nearEdge, -half + 0.55);
    this.appendOffset(this.farEdge, half - 0.55);

    this.roadGrid = new Path2D();
    for (let line = -3; line <= 3; line++) {
      this.appendOffset(this.roadGrid, line * this.width / 8);
    }
    const point = this.samplePoint;
    for (let distance = this.seed % ROAD_GRID_SPACING; distance < this.length; distance += ROAD_GRID_SPACING) {
      this.pointAtDistance(distance, 0, point);
      this.roadGrid.moveTo(point.x - point.normalX * half, point.y - point.normalY * half);
      this.roadGrid.lineTo(point.x + point.normalX * half, point.y + point.normalY * half);
    }

    this.laneMarks = new Path2D();
    for (let lane = -1; lane <= 1; lane++) {
      const offset = lane * this.width / 4;
      for (let distance = 20; distance < this.length - 16; distance += 42) {
        this.pointAtDistance(distance, offset, point);
        this.laneMarks.moveTo(point.x, point.y);
        this.pointAtDistance(distance + 15, offset, point);
        this.laneMarks.lineTo(point.x, point.y);
      }
    }
  }

  prepareColors(ctx) {
    const { width, height } = CONFIG;
    this.surface = ctx.createLinearGradient(-width * 0.12, -height * 0.24, width * 0.94, height * 0.89);
    const ivory = color(PALETTE.ivory);
    const midnight = color(PALETTE.midnight);
    const aether = color(PALETTE.aether);
    const cobalt = color(PALETTE.cobalt);
    const wash = (base, highlight, shade) => {
      const lit = lerpColor(base, ivory, Math.max(0, highlight + this.light * 0.52));
      return lerpColor(lit, midnight, shade).toString();
    };
    this.surface.addColorStop(0, wash(aether, 0.52, 0));
    this.surface.addColorStop(0.16, wash(aether, 0.22, 0.09));
    this.surface.addColorStop(0.32, wash(lerpColor(cobalt, aether, 0.14), 0.27, 0.09));
    this.surface.addColorStop(0.54, wash(cobalt, 0.17, 0.13));
    this.surface.addColorStop(0.83, wash(cobalt, 0.055, 0.20));
    this.surface.addColorStop(1, wash(cobalt, 0.03, 0.38));

    this.edgeColor = ctx.createLinearGradient(0, 0, width * 0.89, height * 0.9);
    this.edgeColor.addColorStop(0, mixColors(PALETTE.aether, PALETTE.ivory, 0.34));
    this.edgeColor.addColorStop(0.59, mixColors(PALETTE.aether, PALETTE.cobalt, 0.44));
    this.edgeColor.addColorStop(1, mixColors(PALETTE.aether, PALETTE.cobalt, 0.70));
    this.underColor = colorWithAlpha(PALETTE.carbon, 0.32);
    this.gridColor = colorWithAlpha(PALETTE.aether, 0.19);
    this.laneColor = colorWithAlpha(PALETTE.ivory, 0.33);
  }

  createPaintCache() {
    const { width, height } = CONFIG;
    const half = this.width / 2;
    const margin = 24;
    let left = width;
    let top = height;
    let right = 0;
    let bottom = 0;
    for (let i = 0; i <= ROAD_SAMPLES; i++) {
      const horizontalRadius = Math.abs(this.normalX[i]) * half + margin;
      const verticalRadius = Math.abs(this.normalY[i]) * half + margin;
      const x = this.centerX[i];
      const y = this.centerY[i];
      if (x + horizontalRadius < 0 || x - horizontalRadius > width) continue;
      if (y + verticalRadius < 0 || y - verticalRadius > height) continue;
      left = Math.min(left, x - horizontalRadius);
      top = Math.min(top, y - verticalRadius);
      right = Math.max(right, x + horizontalRadius);
      bottom = Math.max(bottom, y + verticalRadius);
    }

    this.paintX = Math.max(0, Math.floor(left));
    this.paintY = Math.max(0, Math.floor(top));
    this.paintCanvas = document.createElement('canvas');
    this.paintCanvas.width = Math.max(1, Math.min(width, Math.ceil(right)) - this.paintX);
    this.paintCanvas.height = Math.max(1, Math.min(height, Math.ceil(bottom)) - this.paintY);
    this.paintContext = this.paintCanvas.getContext('2d');
    this.paintContext.translate(-this.paintX, -this.paintY);
    this.prepareColors(this.paintContext);
  }

  repaint() {
    if (!this.paintCanvas) this.createPaintCache();
    const ctx = this.paintContext;
    ctx.clearRect(this.paintX, this.paintY, this.paintCanvas.width, this.paintCanvas.height);
    ctx.save();
    ctx.fillStyle = this.underColor;
    ctx.translate(0, 3.4);
    ctx.fill(this.ribbon);
    ctx.translate(0, -3.4);

    ctx.fillStyle = this.surface;
    ctx.fill(this.ribbon);
    ctx.strokeStyle = this.gridColor;
    ctx.lineWidth = 0.95;
    ctx.stroke(this.roadGrid);
    ctx.strokeStyle = this.laneColor;
    ctx.lineWidth = 1.35;
    ctx.stroke(this.laneMarks);

    ctx.strokeStyle = this.edgeColor;
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 1.25;
    ctx.stroke(this.nearEdge);
    ctx.globalAlpha = 0.37;
    ctx.stroke(this.farEdge);
    ctx.restore();
    this.paintDirty = false;
  }

  draw(ctx) {
    if (this.paintDirty) this.repaint();
    ctx.drawImage(this.paintCanvas, this.paintX, this.paintY);
  }
}
