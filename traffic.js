const TRAFFIC = {
  MIN_VEHICLE_SPEED: 120,
  MAX_VEHICLE_SPEED: 194,
  VEHICLE_ACCELERATION: 91,
  VEHICLE_DECELERATION: 227,
  MIN_FOLLOWING_DISTANCE: 63,
  CONGESTION_THRESHOLD: 0.83,
  RECOVERY_THRESHOLD: 0.42,
  CONGESTION_SPEED_MULTIPLIER: 0.23,
  STOP_AND_GO_INTENSITY: 1,

  capacitySpacing: 253,
  followingTime: 0.90,
  length: [25, 43],
  width: [14, 20],
  trailLength: [49, 87],
  entryGapVariation: 24,
  entryMargin: 60,
  particleRate: [8, 15],
  particleLifetime: [0.65, 2.15],
  particleSize: [4, 13],
  maxParticles: 2600,
  vehicleDeposit: 36,
  particleDeposit: 1.25
};

const PARTICLE_STYLES = [
  { length: 1, width: 1, opacity: 0.57, warmth: 0.025, turn: 0, outline: false },
  { length: 1.3, width: 0.75, opacity: 0.48, warmth: 0.16, turn: 0, outline: false },
  { length: 0.83, width: 0.83, opacity: 0.62, warmth: 0.06, turn: Math.PI / 4, outline: false },
  { length: 1.34, width: 1.34, opacity: 0.51, warmth: 0.04, turn: 0, outline: true }
];
const PARTICLE_ANGLE_STEPS = 36;
const PARTICLE_TILE_SIZE = 48;
const PARTICLE_TILE_CORE = 23;
const PARTICLE_MARGIN = 150;
const GUST_CHANNELS = 40;

class TrafficSystem {
  constructor(roads) {
    this.roads = roads;
    this.vehicleCount = 0;
    this.targetVehicleCount = CONFIG.BASE_VEHICLE_COUNT;
    this.targetUpdatedAt = 0;
    this.lastClickAt = 0;
    this.spawnCredit = 1;
    this.interactionLocked = false;
    this.capacity = 0;
    this.metrics = { trafficDensity: 0, averageVehicleSpeed: 1, congestionIntensity: 0, interactionLocked: false };
    this.speedSum = 0;
    this.sampledVehicles = 0;
    this.slowVehicles = 0;
    this.freeVehicles = [];
    this.activeParticles = [];
    this.freeParticles = Array.from({ length: TRAFFIC.maxParticles }, () => ({}));
    this.gustX = new Float32Array(GUST_CHANNELS);
    this.gustY = new Float32Array(GUST_CHANNELS);
    this.particleAtlas = createParticleAtlas();
    this.carSprites = [createVehicleSprite(false), createVehicleSprite(true)];
    this.trailSprite = createTrailSprite();

    // Cycle between roads and alternate their directions for each wave of arrivals.
    this.entrances = [];
    const laneCount = Math.max(...roads.map((road) => road.lanes.length));
    for (let order = 0; order < laneCount; order++) {
      for (const road of roads) {
        if (order >= road.lanes.length) continue;

        const sideIndex = Math.floor(order / 2);
        const laneIndex = order % 2 === 0 ? sideIndex : road.lanes.length - sideIndex - 1;
        const lane = road.lanes[laneIndex];
        const progress = findEntranceProgress(road, lane);
        const end = road.length - findEntranceProgress(road, { offset: lane.offset, direction: -lane.direction });
        const capacity = (end - progress) / TRAFFIC.capacitySpacing;
        lane.flow = {
          progress,
          end,
          capacity,
          seed: random(2, 200),
          bottleneckPosition: random(0.29, 0.75),
          bottleneckWidth: random(145, 240)
        };
        this.entrances.push({ road, lane });
        this.capacity += capacity;
      }
    }

    this.nextEntrance = Math.floor(random(this.entrances.length));
    this.seedBaseline();
    this.updateCongestionState();
  }

  seedBaseline() {
    const count = this.entrances.length;
    const perLane = Math.floor(CONFIG.BASE_VEHICLE_COUNT / count);
    const extra = CONFIG.BASE_VEHICLE_COUNT % count;
    for (let index = 0; index < count; index++) {
      const { road, lane } = this.entrances[(this.nextEntrance + index) % count];
      const { progress, end } = lane.flow;
      const seedCount = perLane + Number(index < extra);
      for (let slot = seedCount - 1; slot >= 0; slot--) {
        const position = lerp(progress, end, (slot + random(0.2, 0.8)) / seedCount);
        this.spawnVehicle(road, lane, position);
      }
    }
  }

  addVehicles(nowSeconds) {
    if (this.interactionLocked) return false;

    this.updateTarget(nowSeconds);
    if (this.targetVehicleCount >= CONFIG.MAX_VEHICLE_COUNT) return false;

    this.targetVehicleCount = Math.min(CONFIG.MAX_VEHICLE_COUNT, this.targetVehicleCount + CONFIG.VEHICLES_PER_CLICK);
    this.lastClickAt = nowSeconds;
    this.updateCongestionState();
    return true;
  }

  updateTarget(nowSeconds) {
    // Count only wall time after the inactivity deadline, including between frames.
    const deadline = this.interactionLocked ? this.targetUpdatedAt : this.lastClickAt + CONFIG.INACTIVITY_DELAY;
    const decayFrom = Math.max(this.targetUpdatedAt, deadline);
    const idleTime = Math.max(0, nowSeconds - decayFrom);
    this.targetVehicleCount = Math.max(CONFIG.BASE_VEHICLE_COUNT, this.targetVehicleCount - CONFIG.VEHICLE_DECAY_RATE * idleTime);
    this.targetUpdatedAt = nowSeconds;
  }

  updateCongestionState() {
    const { metrics, vehicleCount, capacity } = this;
    const pending = Math.max(0, this.targetVehicleCount - vehicleCount);
    const currentDensity = vehicleCount / capacity;
    const slowShare = this.slowVehicles / Math.max(1, this.sampledVehicles);
    const movementPressure = 0.62 * (1 - metrics.averageVehicleSpeed) + 0.38 * slowShare;
    const load = (vehicleCount + pending * 0.40) / capacity;
    const pressure = load * 0.80 + movementPressure * 0.55;
    metrics.trafficDensity = Math.min(1, currentDensity);
    metrics.congestionIntensity = smoothRatio(0.25, 1, pressure);

    if (!this.interactionLocked && pressure >= TRAFFIC.CONGESTION_THRESHOLD) {
      this.interactionLocked = true;
      // Cancel excess demand so a queue cannot immediately refill during recovery.
      this.targetVehicleCount = Math.min(this.targetVehicleCount, Math.max(CONFIG.BASE_VEHICLE_COUNT, vehicleCount));
    } else if (this.interactionLocked && pressure <= TRAFFIC.RECOVERY_THRESHOLD && slowShare < 0.19) {
      this.interactionLocked = false;
    }
    metrics.interactionLocked = this.interactionLocked;
  }

  spawnNextVehicle(time) {
    const count = this.entrances.length;
    for (let checked = 0; checked < count; checked++) {
      const { road, lane } = this.entrances[this.nextEntrance];
      const { progress, seed } = lane.flow;
      this.nextEntrance = (this.nextEntrance + 1) % count;
      const gap = TRAFFIC.MIN_FOLLOWING_DISTANCE + 4 + noise(seed, time * 0.041) * TRAFFIC.entryGapVariation;
      const last = lane.vehicles[lane.vehicles.length - 1];
      if (last && last.progress - progress < gap) continue;

      this.spawnVehicle(road, lane, progress);
      return true;
    }
    return false;
  }

  spawnVehicle(road, lane, progress) {
    if (this.vehicleCount >= CONFIG.MAX_VEHICLE_COUNT) return;

    const vehicle = this.freeVehicles.pop() || {};
    const size = random();
    vehicle.progress = progress;
    vehicle.length = lerp(...TRAFFIC.length, size);
    vehicle.width = lerp(...TRAFFIC.width, size);
    vehicle.maximumSpeed = random(TRAFFIC.MAX_VEHICLE_SPEED * 0.91, TRAFFIC.MAX_VEHICLE_SPEED);
    vehicle.desiredSpeed = random(TRAFFIC.MIN_VEHICLE_SPEED, vehicle.maximumSpeed);
    vehicle.speed = vehicle.desiredSpeed;
    vehicle.speedRatio = 1;
    vehicle.acceleration = TRAFFIC.VEHICLE_ACCELERATION * random(0.82, 1.18);
    vehicle.deceleration = TRAFFIC.VEHICLE_DECELERATION * random(0.86, 1.14);
    vehicle.minimumFollowingDistance = TRAFFIC.MIN_FOLLOWING_DISTANCE + size * 4;
    const leader = lane.vehicles[lane.vehicles.length - 1];
    vehicle.distanceAhead = leader ? leader.progress - progress : Infinity;
    vehicle.stoppedTime = 0;
    vehicle.strength = random(0.82, 1.11);
    vehicle.trailLength = random(...TRAFFIC.trailLength);
    vehicle.particleRate = random(...TRAFFIC.particleRate);
    vehicle.particleClock = random();
    vehicle.sprite = this.carSprites[Number(size > 0.63)];
    this.updateVehiclePose(vehicle, road, lane);
    lane.vehicles.push(vehicle);
    this.vehicleCount++;
  }

  updateVehiclePose(vehicle, road, lane) {
    const distance = lane.direction > 0 ? vehicle.progress : road.length - vehicle.progress;
    road.pointAtDistance(distance, lane.offset, vehicle);
    if (lane.direction < 0) vehicle.angle += Math.PI;
    vehicle.forwardX = Math.cos(vehicle.angle);
    vehicle.forwardY = Math.sin(vehicle.angle);
    vehicle.rearX = vehicle.x - vehicle.forwardX * vehicle.length * 0.48;
    vehicle.rearY = vehicle.y - vehicle.forwardY * vehicle.length * 0.48;
    vehicle.visible = nearArtboard(vehicle.x, vehicle.y, 125);
  }

  update(dt, time, field, nowSeconds) {
    this.updateTarget(nowSeconds);
    this.speedSum = 0;
    this.sampledVehicles = 0;
    this.slowVehicles = 0;
    for (const road of this.roads) {
      const pace = 0.82 + noise(road.seed * 0.031, time * 0.054) * 0.36;
      for (const lane of road.lanes) this.updateLane(road, lane, pace, dt, time, field);
    }

    this.metrics.averageVehicleSpeed = this.speedSum / Math.max(1, this.sampledVehicles);
    this.updateCongestionState();
    this.spawnCredit = Math.min(2, this.spawnCredit + dt * CONFIG.VEHICLE_SPAWN_RATE);
    const desired = this.interactionLocked ? CONFIG.BASE_VEHICLE_COUNT : Math.floor(this.targetVehicleCount);
    while (this.vehicleCount < desired && this.spawnCredit >= 1 && this.spawnNextVehicle(time)) {
      this.spawnCredit--;
    }
    this.updateCongestionState();

    this.updateParticles(dt, time, field);
  }

  updateLane(road, lane, pace, dt, time, field) {
    const cars = lane.vehicles;
    if (cars.length === 0) return;

    const flow = lane.flow;
    const density = cars.length / flow.capacity;
    const localPressure = smoothRatio(0.38, 0.95, density);
    const drift = (noise(flow.seed + 37, time * 0.16) - 0.5) * 0.18;
    const center = lerp(flow.progress, flow.end, flow.bottleneckPosition + drift);
    const interruption = smoothRatio(0.39, 0.62, noise(flow.seed + 102, time * 0.38));
    let leader = null;
    for (const vehicle of cars) {
      const influence = localPressure * (1 - smoothRatio(0.18, 1, Math.abs(vehicle.progress - center) / flow.bottleneckWidth));
      this.moveVehicle(vehicle, leader, pace, influence, interruption, dt);
      leader = vehicle;
      if (vehicle.progress >= road.length) continue;

      this.speedSum += vehicle.speedRatio;
      this.sampledVehicles++;
      this.slowVehicles += Number(vehicle.speedRatio < 0.31);
      this.updateVehiclePose(vehicle, road, lane);
      if (!nearArtboard(vehicle.rearX, vehicle.rearY, PARTICLE_MARGIN)) continue;

      const emission = vehicle.strength * lerp(CONFIG.IDLING_EMISSION_RATE, 1, smoothRatio(0, 0.69, vehicle.speedRatio));
      field?.deposit(vehicle.rearX, vehicle.rearY, TRAFFIC.vehicleDeposit * emission * dt);
      vehicle.particleClock += vehicle.particleRate * emission * dt;
      while (vehicle.particleClock >= 1) {
        this.emitParticle(vehicle);
        vehicle.particleClock--;
      }
    }

    while (cars.length && cars[0].progress >= road.length) {
      this.freeVehicles.push(cars.shift());
      this.vehicleCount--;
    }
    if (cars.length) cars[0].distanceAhead = Infinity;
  }

  moveVehicle(vehicle, leader, pace, influence, interruption, dt) {
    const freeSpeed = Math.min(vehicle.maximumSpeed, vehicle.desiredSpeed * pace);
    const reducedSpeed = freeSpeed * lerp(1, TRAFFIC.CONGESTION_SPEED_MULTIPLIER, influence);
    const brakeWave = interruption * TRAFFIC.STOP_AND_GO_INTENSITY * smoothRatio(0.40, 0.96, influence);
    const release = smoothRatio(1.7, 3.9, vehicle.stoppedTime) * freeSpeed * 0.32;
    let desired = Math.max(release, reducedSpeed * (1 - brakeWave));
    if (desired < 3) desired = 0;

    // Progress follows the lane's arc length, so following distance stays valid on curves.
    vehicle.distanceAhead = leader ? leader.progress - vehicle.progress : Infinity;
    const clearance = Math.max(0, vehicle.distanceAhead - vehicle.minimumFollowingDistance);
    desired = Math.min(desired, clearance / TRAFFIC.followingTime);
    if (leader) desired = Math.min(desired, leader.speed + clearance / 1.15);

    const delta = Math.min(vehicle.acceleration * dt, Math.max(-vehicle.deceleration * dt, desired - vehicle.speed));
    const distance = Math.min(clearance, (vehicle.speed + delta) * dt);
    vehicle.progress += distance;
    vehicle.distanceAhead -= distance;
    if (dt > 0) vehicle.speed = distance / dt;
    vehicle.speedRatio = Math.min(1, vehicle.speed / vehicle.desiredSpeed);
    vehicle.stoppedTime = Math.max(0, vehicle.stoppedTime + (vehicle.speed < 4 ? dt : -dt * 0.55));
  }

  emitParticle(vehicle) {
    const particle = this.freeParticles.pop();
    if (!particle) return;

    const forwardX = vehicle.forwardX;
    const forwardY = vehicle.forwardY;
    const side = random(-vehicle.width * 0.36, vehicle.width * 0.36);
    const spread = random(-46, 46);
    const wake = random(11, 46) * lerp(0.5, 1, vehicle.speedRatio);
    const shapeChoice = random();
    particle.style = shapeChoice < 0.37 ? 0 : shapeChoice < 0.59 ? 1 : shapeChoice < 0.78 ? 2 : 3;
    particle.x = vehicle.rearX - forwardY * side;
    particle.y = vehicle.rearY + forwardX * side;
    particle.vx = -forwardX * wake - forwardY * spread;
    particle.vy = -forwardY * wake + forwardX * spread;
    particle.age = 0;
    particle.lifetime = random(...TRAFFIC.particleLifetime);
    particle.size = random(...TRAFFIC.particleSize);
    particle.angle = vehicle.angle + PARTICLE_STYLES[particle.style].turn + random(-0.42, 0.42);
    particle.spin = random(-1.4, 1.4);
    particle.gust = Math.floor(random(GUST_CHANNELS));
    particle.strength = vehicle.strength * random(0.67, 1.2);
    this.activeParticles.push(particle);
  }

  updateParticles(dt, time, field) {
    // Reuse Perlin samples while each particle keeps its own initial velocity.
    for (let i = 0; i < GUST_CHANNELS; i++) {
      const phase = 3 + i * 17.1;
      this.gustX[i] = (noise(phase, time * 0.73) - 0.5) * 43;
      this.gustY[i] = (noise(phase + 73, time * 0.59) - 0.5) * 43;
    }

    for (let i = this.activeParticles.length - 1; i >= 0; i--) {
      const particle = this.activeParticles[i];
      particle.age += dt;
      if (particle.age >= particle.lifetime || !nearArtboard(particle.x, particle.y, PARTICLE_MARGIN)) {
        this.freeParticles.push(particle);
        this.activeParticles[i] = this.activeParticles[this.activeParticles.length - 1];
        this.activeParticles.pop();
        continue;
      }

      const dispersed = particle.age / particle.lifetime;
      const drag = 1 - dispersed * 0.52;
      particle.x += (particle.vx * drag + this.gustX[particle.gust] + 15) * dt;
      particle.y += (particle.vy * drag + this.gustY[particle.gust] + 4) * dt;
      particle.angle += particle.spin * dt;
      field?.deposit(particle.x, particle.y, TRAFFIC.particleDeposit * particle.strength * (1 - 0.68 * dispersed) * dt);
    }
  }

  drawRoadTraffic(ctx, road) {
    for (const lane of road.lanes) {
      for (const vehicle of lane.vehicles) {
        if (!vehicle.visible) continue;

        const trailWidth = vehicle.width * 1.95;
        const trailLength = vehicle.trailLength * lerp(0.15, 1, vehicle.speedRatio);
        ctx.save();
        ctx.translate(vehicle.rearX, vehicle.rearY);
        ctx.rotate(vehicle.angle);
        ctx.globalAlpha = Math.min(1, vehicle.strength * lerp(0.68, 1, vehicle.speedRatio));
        ctx.drawImage(this.trailSprite, -trailLength, -trailWidth / 2, trailLength + 3, trailWidth);
        ctx.restore();
      }
    }

    for (const lane of road.lanes) {
      for (const vehicle of lane.vehicles) {
        if (!vehicle.visible) continue;

        ctx.save();
        ctx.translate(vehicle.x, vehicle.y);
        ctx.rotate(vehicle.angle);
        const halfHeight = vehicle.width * 1.333;
        ctx.drawImage(vehicle.sprite, -vehicle.length, -halfHeight, vehicle.length * 2, halfHeight * 2);
        ctx.restore();
      }
    }
  }

  drawParticles(ctx) {
    const tile = PARTICLE_TILE_SIZE;
    const angleScale = PARTICLE_ANGLE_STEPS / Math.PI;
    const drawScale = tile / PARTICLE_TILE_CORE;
    ctx.save();
    for (const particle of this.activeParticles) {
      if (!nearArtboard(particle.x, particle.y, 24)) continue;

      const dispersed = particle.age / particle.lifetime;
      const style = PARTICLE_STYLES[particle.style];
      const alpha = style.opacity * particle.strength * (1 - dispersed) ** 1.06;
      if (alpha < 0.028) continue;

      const frame = Math.round(particle.angle * angleScale) % PARTICLE_ANGLE_STEPS;
      const column = frame < 0 ? frame + PARTICLE_ANGLE_STEPS : frame;
      const size = particle.size * (0.66 + 1.11 * dispersed) * drawScale;
      ctx.globalAlpha = alpha;
      ctx.drawImage(this.particleAtlas, column * tile, particle.style * tile, tile, tile,
        particle.x - size / 2, particle.y - size / 2, size, size);
    }
    ctx.restore();
  }
}

function smoothRatio(minimum, maximum, value) {
  const ratio = Math.min(1, Math.max(0, (value - minimum) / (maximum - minimum)));
  return ratio * ratio * (3 - 2 * ratio);
}

function findEntranceProgress(road, lane) {
  // Start near the viewport while leaving room for the vehicle and its glow.
  const point = {};
  const step = 30;
  const insideMargin = (progress) => {
    const distance = lane.direction > 0 ? progress : road.length - progress;
    road.pointAtDistance(distance, lane.offset, point);
    return nearArtboard(point.x, point.y, TRAFFIC.entryMargin);
  };

  if (insideMargin(0)) return 0;
  for (let checkpoint = step; checkpoint < road.length; checkpoint += step) {
    if (!insideMargin(checkpoint)) continue;

    let outside = checkpoint - step;
    let inside = checkpoint;
    for (let iteration = 0; iteration < 9; iteration++) {
      const midpoint = (outside + inside) / 2;
      if (insideMargin(midpoint)) inside = midpoint;
      else outside = midpoint;
    }
    return outside;
  }
  return 0;
}

function nearArtboard(x, y, margin) {
  return x > -margin && x < CONFIG.width + margin && y > -margin && y < CONFIG.height + margin;
}

function createParticleAtlas() {
  const canvas = document.createElement('canvas');
  const tile = PARTICLE_TILE_SIZE;
  canvas.width = tile * PARTICLE_ANGLE_STEPS;
  canvas.height = tile * PARTICLE_STYLES.length;
  const ctx = canvas.getContext('2d');
  ctx.lineWidth = 2.65;

  PARTICLE_STYLES.forEach((style, row) => {
    const shade = mixColors(PALETTE.flame, PALETTE.ivory, style.warmth);
    const width = PARTICLE_TILE_CORE * style.length;
    const height = PARTICLE_TILE_CORE * style.width;
    ctx.fillStyle = shade;
    ctx.strokeStyle = shade;
    for (let frame = 0; frame < PARTICLE_ANGLE_STEPS; frame++) {
      ctx.save();
      ctx.translate(tile * (frame + 0.5), tile * (row + 0.5));
      ctx.rotate(frame * Math.PI / PARTICLE_ANGLE_STEPS);
      if (style.outline) ctx.strokeRect(-width / 2, -height / 2, width, height);
      else ctx.fillRect(-width / 2, -height / 2, width, height);
      ctx.restore();
    }
  });
  return canvas;
}

function createVehicleSprite(longCabin) {
  const canvas = document.createElement('canvas');
  canvas.width = 72;
  canvas.height = 48;
  const ctx = canvas.getContext('2d');
  ctx.translate(36, 24);

  const underglow = ctx.createRadialGradient(0, 0, 4, 0, 0, 23);
  underglow.addColorStop(0, colorWithAlpha(PALETTE.aether, 0.42));
  underglow.addColorStop(1, colorWithAlpha(PALETTE.aether, 0));
  ctx.fillStyle = underglow;
  ctx.fillRect(-24, -22, 48, 44);
  for (const y of [-5, 5]) {
    const halo = ctx.createRadialGradient(16, y, 0.5, 16, y, 11);
    halo.addColorStop(0, colorWithAlpha(PALETTE.ivory, 0.94));
    halo.addColorStop(0.34, colorWithAlpha(PALETTE.aether, 0.48));
    halo.addColorStop(1, colorWithAlpha(PALETTE.aether, 0));
    ctx.fillStyle = halo;
    ctx.fillRect(5, y - 11, 22, 22);
  }

  ctx.fillStyle = colorWithAlpha(PALETTE.midnight, 0.7);
  ctx.fillRect(-16.5, -8, 35, 19);
  const paint = ctx.createLinearGradient(0, -9, 0, 9);
  paint.addColorStop(0, PALETTE.ivory);
  paint.addColorStop(0.65, PALETTE.ivory);
  paint.addColorStop(1, mixColors(PALETTE.ivory, PALETTE.aether, 0.68));
  ctx.fillStyle = paint;
  ctx.beginPath();
  ctx.moveTo(-15, -9);
  ctx.lineTo(13.8, -9);
  ctx.lineTo(18, -6.7);
  ctx.lineTo(18, 6.7);
  ctx.lineTo(13.8, 9);
  ctx.lineTo(-15, 9);
  ctx.lineTo(-18, 6.3);
  ctx.lineTo(-18, -6.3);
  ctx.closePath();
  ctx.fill();

  const cabinLeft = longCabin ? -11.2 : -8.2;
  ctx.fillStyle = PALETTE.cobalt;
  ctx.fillRect(cabinLeft, -6.5, 9.5 - cabinLeft, 13);
  ctx.fillStyle = PALETTE.midnight;
  ctx.beginPath();
  ctx.moveTo(3.2, -6.5);
  ctx.lineTo(9.4, -5.3);
  ctx.lineTo(9.4, 5.3);
  ctx.lineTo(3.2, 6.5);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = mixColors(PALETTE.cobalt, PALETTE.aether, 0.37);
  ctx.fillRect(cabinLeft + 4, -5, -cabinLeft - 1.8, 10);
  ctx.fillStyle = colorWithAlpha(PALETTE.aether, 0.68);
  ctx.fillRect(cabinLeft + 3, -6.5, 9.3 - cabinLeft, 0.85);

  for (const y of [-6.0, 3.9]) {
    ctx.fillStyle = PALETTE.ivory;
    ctx.fillRect(15.6, y, 3.1, 2);
    ctx.fillStyle = mixColors(PALETTE.ivory, PALETTE.flame, 0.46);
    ctx.fillRect(-17.6, y, 2.4, 2.1);
  }
  return canvas;
}

function createTrailSprite() {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 42;
  const ctx = canvas.getContext('2d');
  const lengthwise = ctx.createLinearGradient(0, 0, canvas.width, 0);
  lengthwise.addColorStop(0, colorWithAlpha(PALETTE.flame, 0));
  lengthwise.addColorStop(0.34, colorWithAlpha(PALETTE.flame, 0.12));
  lengthwise.addColorStop(0.63, colorWithAlpha(PALETTE.flame, 0.48));
  lengthwise.addColorStop(0.88, colorWithAlpha(PALETTE.flame, 0.75));
  lengthwise.addColorStop(1, colorWithAlpha(PALETTE.ivory, 0.79));
  ctx.fillStyle = lengthwise;
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  ctx.globalCompositeOperation = 'destination-in';
  const crosswise = ctx.createLinearGradient(0, 0, 0, canvas.height);
  crosswise.addColorStop(0, colorWithAlpha(PALETTE.ivory, 0));
  crosswise.addColorStop(0.16, colorWithAlpha(PALETTE.ivory, 0.09));
  crosswise.addColorStop(0.35, colorWithAlpha(PALETTE.ivory, 0.63));
  crosswise.addColorStop(0.5, PALETTE.ivory);
  crosswise.addColorStop(0.65, colorWithAlpha(PALETTE.ivory, 0.63));
  crosswise.addColorStop(0.84, colorWithAlpha(PALETTE.ivory, 0.09));
  crosswise.addColorStop(1, colorWithAlpha(PALETTE.ivory, 0));
  ctx.fillStyle = crosswise;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  return canvas;
}
