const FIELD_SETTINGS = {
  cellWidth: 22,
  cellHeight: 27,
  skew: [0.31, 0.37],
  updateInterval: 1 / 12,
  verticalDiffusionWeight: 0.70,
  diagonalDiffusionWeight: 0.12,
  advection: 0.30,
  gradient: [
    [0, 'midnight', 'carbon', 0.60],
    [0.13, 'midnight', 'carbon', 0.35],
    [0.25, 'midnight', 'cobalt', 0.13],
    [0.42, 'cobalt', 'carbon', 0.09],
    [0.61, 'aether'],
    [0.73, 'ivory'],
    [0.86, 'flame', 'ivory', 0.12],
    [0.94, 'flame', 'carbon', 0.07],
    [1, 'flame', 'carbon', 0.18],
  ],
};

class EmissionField {
  constructor(roads) {
    const { cellWidth, cellHeight, skew, advection, verticalDiffusionWeight, diagonalDiffusionWeight, updateInterval } = FIELD_SETTINGS;
    const margin = 10;
    this.depositStrength = Math.max(0, CONFIG.EMISSION_DEPOSIT_STRENGTH);
    this.depositMultiplier = 1;
    this.diffusionRate = Math.max(0, CONFIG.EMISSION_DIFFUSION_RATE);
    this.decayRate = Math.max(0, CONFIG.NORMAL_EMISSION_DECAY_RATE ?? CONFIG.ACTIVE_EMISSION_DECAY_RATE);
    this.maximumIntensity = Math.max(0, CONFIG.EMISSION_MAX_INTENSITY);
    this.colorThreshold = Math.max(0.01, CONFIG.EMISSION_COLOR_THRESHOLD);
    // Keep the transport weights nonnegative, even with higher diffusion or wind.
    const outflow = 2 * this.diffusionRate * (1 + verticalDiffusionWeight + diagonalDiffusionWeight)
      + advection * 1.95;
    this.maximumStep = Math.min(updateInterval * 1.5, 0.88 / outflow);
    this.skew = random(...skew);
    this.seed = random(1000);
    this.left = -Math.ceil(CONFIG.height * this.skew / cellWidth + margin) * cellWidth - random(cellWidth);
    this.top = -margin * cellHeight - random(cellHeight);
    this.columns = Math.ceil((CONFIG.width - this.left) / cellWidth) + margin;
    this.rows = Math.ceil((CONFIG.height - this.top) / cellHeight) + margin;
    this.elapsed = 0;

    const size = this.columns * this.rows;
    this.intensity = new Float32Array(size);
    this.nextIntensity = new Float32Array(size);
    this.influx = new Float32Array(size);
    this.grain = new Float32Array(size);
    this.shades = new Uint8Array(size);
    this.insets = [];

    this.layer = document.createElement('canvas');
    this.layer.width = CONFIG.width;
    this.layer.height = CONFIG.height;
    this.context = this.layer.getContext('2d', { alpha: false });
    this.context.imageSmoothingEnabled = false;
    this.tiles = document.createElement('canvas');
    this.tiles.width = this.columns;
    this.tiles.height = this.rows;
    this.tileContext = this.tiles.getContext('2d', { alpha: false });
    this.tilePixels = this.tileContext.createImageData(this.columns, this.rows);
    for (let i = 3; i < this.tilePixels.data.length; i += 4) this.tilePixels.data[i] = 255;

    this.colorTable = this.buildColorTable();
    this.rowRanges = this.prepareVisibleCells();
    this.primeFromTraffic(roads);
    this.paint();
  }

  buildColorTable() {
    const stops = FIELD_SETTINGS.gradient.map(([position, color, tint, amount]) => {
      const rgb = this.hexChannels(PALETTE[color]);
      if (tint) {
        const target = this.hexChannels(PALETTE[tint]);
        for (let i = 0; i < rgb.length; i++) rgb[i] += (target[i] - rgb[i]) * amount;
      }
      return { position, rgb };
    });

    const colors = [];
    let stop = 1;
    for (let index = 0; index < 256; index++) {
      const amount = index / 255;
      while (amount > stops[stop].position) stop++;
      const low = stops[stop - 1];
      const high = stops[stop];
      const blend = (amount - low.position) / (high.position - low.position);
      const [red, green, blue] = low.rgb.map((channel, i) => Math.round(channel + (high.rgb[i] - channel) * blend));
      colors.push({ red, green, blue, css: `rgb(${red}, ${green}, ${blue})` });
    }
    return colors;
  }

  hexChannels(hex) {
    const value = Number.parseInt(hex.slice(1), 16);
    return [value >> 16, (value >> 8) & 255, value & 255];
  }

  prepareVisibleCells() {
    const { cellWidth, cellHeight } = FIELD_SETTINGS;
    const ranges = [];
    for (let row = 0; row < this.rows; row++) {
      const y = this.top + row * cellHeight;
      if (y + cellHeight < 0 || y > CONFIG.height) continue;

      const first = Math.max(0, Math.floor((-this.left - (y + cellHeight) * this.skew) / cellWidth));
      const last = Math.min(this.columns - 1, Math.ceil((CONFIG.width - this.left - y * this.skew) / cellWidth));
      ranges.push({ row, first, last });

      for (let column = first; column <= last; column++) {
        const index = row * this.columns + column;
        const drift = noise(this.seed + column * 0.12, row * 0.11) - 0.5;
        this.grain[index] = drift * 0.16 + random(-0.057, 0.057);
        if (random() < 0.36) {
          this.insets.push({ index, x: this.left + column * cellWidth, y, style: Math.floor(random(1, 13)) });
        }
      }
    }
    return ranges;
  }

  deposit(x, y, amount) {
    const { cellWidth, cellHeight } = FIELD_SETTINGS;
    const u = (x - y * this.skew - this.left) / cellWidth - 0.5;
    const v = (y - this.top) / cellHeight - 0.5;
    const column = Math.floor(u);
    const row = Math.floor(v);
    if (column < 1 || row < 1 || column >= this.columns - 2 || row >= this.rows - 2) return;

    const offsetX = u - column;
    const offsetY = v - row;
    const scaledAmount = amount * this.depositStrength * this.depositMultiplier;
    const left = scaledAmount * (1 - offsetX);
    const right = scaledAmount * offsetX;
    const index = row * this.columns + column;
    this.influx[index] += left * (1 - offsetY);
    this.influx[index + 1] += right * (1 - offsetY);
    this.influx[index + this.columns] += left * offsetY;
    this.influx[index + this.columns + 1] += right * offsetY;
  }

  primeFromTraffic(roads) {
    const stepTime = Math.min(FIELD_SETTINGS.updateInterval, this.maximumStep);
    const point = {};
    const stride = 13;
    // Estimate the air quality of traffic already moving through the scene on arrival.
    for (const road of roads) {
      for (const lane of road.lanes) {
        const amount = 46 * lane.vehicles.length * stride * stepTime / road.length;
        for (let distance = stride / 2; distance < road.length; distance += stride) {
          road.pointAtDistance(distance, lane.offset, point);
          const normalX = -Math.sin(point.angle);
          const normalY = Math.cos(point.angle);
          this.deposit(point.x, point.y, amount * 0.72);
          this.deposit(point.x + normalX * 31, point.y + normalY * 31, amount * 0.14);
          this.deposit(point.x - normalX * 31, point.y - normalY * 31, amount * 0.14);
        }
      }
    }
    for (let time = 0; time < 20; time += stepTime) this.diffuse(stepTime, 0);
    this.influx.fill(0);
  }

  update(dt, time, decayRate) {
    this.decayRate = decayRate;
    this.elapsed += dt;
    const { updateInterval } = FIELD_SETTINGS;
    if (this.elapsed < updateInterval) return;

    const steps = Math.ceil(this.elapsed / this.maximumStep);
    const stepTime = this.elapsed / steps;
    for (let step = 0; step < steps; step++) this.diffuse(stepTime, time, 1 / steps);
    this.influx.fill(0);
    this.elapsed = 0;
    this.paint();
  }

  diffuse(dt, time, influxWeight = 1) {
    const { verticalDiffusionWeight, diagonalDiffusionWeight, advection } = FIELD_SETTINGS;
    const horizontal = this.diffusionRate * dt;
    const vertical = horizontal * verticalDiffusionWeight;
    const diagonal = horizontal * diagonalDiffusionWeight;
    const wind = advection * dt * (0.65 + noise(this.seed, time * 0.08) * 0.7);
    const lift = advection * dt * (noise(this.seed + 10, time * 0.06) - 0.6);
    const columns = this.columns;
    const upwind = lift >= 0 ? -columns : columns;
    const upwindWeight = Math.abs(lift);
    // Transport redistributes stored emissions, with zero-valued outer cells absorbing outflow.
    const centerWeight = 1 - 2 * (horizontal + vertical + diagonal) - wind - upwindWeight;
    const decay = this.decayRate * dt;
    const retained = Math.exp(-decay);
    // Treat new emissions as arriving throughout the step so they also begin to decay.
    const retainedInflux = influxWeight * (decay > 0 ? -Math.expm1(-decay) / decay : 1);
    const source = this.intensity;
    const destination = this.nextIntensity;
    for (let row = 1; row < this.rows - 1; row++) {
      const end = row * columns + columns - 1;
      for (let index = row * columns + 1; index < end; index++) {
        const transported = source[index] * centerWeight
          + horizontal * (source[index - 1] + source[index + 1])
          + vertical * (source[index - columns] + source[index + columns])
          + diagonal * (source[index - columns + 1] + source[index + columns - 1])
          + wind * source[index - 1] + upwindWeight * source[index + upwind];
        const concentration = transported * retained + this.influx[index] * retainedInflux;
        destination[index] = Math.min(this.maximumIntensity, concentration);
      }
    }
    this.intensity = destination;
    this.nextIntensity = source;
  }

  paint() {
    const { cellWidth, cellHeight } = FIELD_SETTINGS;
    const ctx = this.context;
    const pixels = this.tilePixels.data;
    let totalEmission = 0;
    let cellCount = 0;
    for (const { row, first, last } of this.rowRanges) {
      cellCount += last - first + 1;
      for (let column = first; column <= last; column++) {
        const index = row * this.columns + column;
        const intensity = this.intensity[index] / this.colorThreshold;
        totalEmission += intensity;
        const excessHeat = Math.max(0, intensity - 0.86);
        const compression = 0.14 / (0.14 + excessHeat);
        const tone = Math.min(0.86, intensity) + excessHeat * compression;
        const grain = Math.min(1, 0.15 + intensity * 2.5) * (0.5 + compression * 0.5);
        const shade = tone + this.grain[index] * grain;
        const colorIndex = Math.min(255, Math.max(0, Math.round(shade * 255)));
        const color = this.colorTable[colorIndex];
        const channel = index * 4;
        this.shades[index] = colorIndex;
        pixels[channel] = color.red;
        pixels[channel + 1] = color.green;
        pixels[channel + 2] = color.blue;
      }
    }
    this.averageEmissionIntensity = Math.min(1, totalEmission / Math.max(1, cellCount));

    // Rasterizing adjacent cells together avoids antialias seams along their shared edges.
    this.tileContext.putImageData(this.tilePixels, 0, 0);
    ctx.setTransform(1, 0, this.skew, 1, 0, 0);
    ctx.drawImage(this.tiles, this.left, this.top, this.columns * cellWidth, this.rows * cellHeight);

    for (const { index, x, y, style } of this.insets) {
      if (this.intensity[index] > 0.28 * this.colorThreshold) this.paintInset(ctx, x, y, style, this.shades[index]);
    }
    ctx.resetTransform();
  }

  paintInset(ctx, x, y, inset, colorIndex) {
    const size = 3 + (inset % 5) * 1.8;
    const left = x + 2 + (inset % 4) * 2;
    const top = y + 3 + (inset % 5) * 2;
    const shade = this.colorTable[Math.max(0, colorIndex - 18 - inset * 2)].css;
    if (inset % 3 === 0) {
      ctx.strokeStyle = shade;
      ctx.lineWidth = 0.85;
      ctx.globalAlpha = 0.64;
      ctx.strokeRect(left, top, size + 2, size + 2);
    } else {
      ctx.fillStyle = shade;
      ctx.globalAlpha = 0.47;
      ctx.fillRect(left, top, size, size);
    }
    ctx.globalAlpha = 1;
  }

  draw(ctx) {
    ctx.drawImage(this.layer, 0, 0);
  }
}
