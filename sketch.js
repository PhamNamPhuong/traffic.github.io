const CONFIG = Object.freeze({
  width: 1920,
  height: 1080,
  roadCount: 5,
  roadWidth: [124, 210],
  animationSpeed: 1,

  // Traffic limits include cars on the offscreen ends of the highways.
  BASE_VEHICLE_COUNT: 36,
  MAX_VEHICLE_COUNT: 168,
  VEHICLES_PER_CLICK: 10,
  VEHICLE_SPAWN_RATE: 34,
  INACTIVITY_DELAY: 3,
  VEHICLE_DECAY_RATE: 5,

  // Current emissions respond to the number and movement of vehicles on the roads.
  EMISSION_DEPOSIT_STRENGTH: 1,
  HIGH_DENSITY_EMISSION_BOOST: 2,
  IDLING_EMISSION_RATE: 0.58,
  EMISSION_DIFFUSION_RATE: 1.55,
  NORMAL_EMISSION_DECAY_RATE: 0.14,
  ACTIVE_EMISSION_DECAY_RATE: 0.12,
  CONGESTED_EMISSION_DECAY_RATE: 0.055,
  RECOVERY_EMISSION_DECAY_RATE: 0.42,
  EMISSION_RESPONSE_TIME: 0.32,
  EMISSION_BASELINE_RECOVERY_TIME: 4,
  EMISSION_MAX_INTENSITY: 12,
  EMISSION_COLOR_THRESHOLD: 4.7,
});

// sRGB swatch values sampled from references/color-palette.png.
const PALETTE = Object.freeze({
  ivory: '#F3F1EA',
  aether: '#69C2E7',
  midnight: '#090E5C',
  flame: '#FF3700',
  cobalt: '#003AAA',
  carbon: '#020202',
});

let highways;
let traffic;
let emissionField;
let soundscape;
let hintMessages;
let showingOverload = false;
let elapsed = 0;
let emissionDecayRate = CONFIG.NORMAL_EMISSION_DECAY_RATE;
let emissionRecoveryRemaining = 0;

function setup() {
  pixelDensity(1);
  const canvas = createCanvas(CONFIG.width, CONFIG.height);
  canvas.parent('artwork-canvas');
  canvas.elt.setAttribute('role', 'img');
  canvas.elt.setAttribute('aria-label', 'Curving highways with moving traffic and a grid that responds to vehicle emissions');
  canvas.elt.setAttribute('aria-describedby', 'interaction-hint');
  noiseSeed(Math.floor(Math.random() * 0x100000000));
  highways = createHighways();
  for (const road of highways) road.updateGeometry(0);
  traffic = new TrafficSystem(highways);
  emissionField = new EmissionField(highways);
  soundscape = new TrafficSound();
  trackArtworkVisibility(document.getElementById('artwork'));
  hintMessages = document.querySelectorAll('#interaction-hint span');

  canvas.elt.addEventListener('click', () => {
    const accepted = traffic.addVehicles(performance.now() / 1000);
    if (accepted || traffic.interactionLocked) soundscape.handleClick(accepted);
    updateInteractionHint();
  });

  const soundToggle = document.querySelector('#sound-toggle');
  const soundLabel = soundToggle.querySelector('span');
  soundToggle.addEventListener('click', () => {
    const muted = soundToggle.getAttribute('aria-pressed') === 'false';
    soundscape.setMuted(muted);
    soundToggle.setAttribute('aria-pressed', String(muted));
    soundLabel.textContent = muted ? 'Unmute' : 'Mute';
  });
}

function trackArtworkVisibility(artwork) {
  let inViewport = false;
  const updateAudio = () => soundscape.setInView(inViewport && !document.hidden);
  const observer = new IntersectionObserver(([entry]) => {
    inViewport = entry.isIntersecting && entry.intersectionRatio > 0;
    updateAudio();
  }, { threshold: [0, 0.01] });
  observer.observe(artwork);
  document.addEventListener('visibilitychange', updateAudio);
}

function draw() {
  const frameSeconds = Math.min(deltaTime / 1000, 0.25) * CONFIG.animationSpeed;
  const steps = Math.max(1, Math.ceil(frameSeconds / 0.05));
  const dt = frameSeconds / steps;
  const now = performance.now() / 1000;

  // Keep vehicle deposits and field transport on the same clock on slow frames.
  for (let step = 0; step < steps; step++) {
    elapsed += dt;
    for (const road of highways) road.updateGeometry(elapsed);
    updateEmissionConditions(dt, now);
    traffic.update(dt, elapsed, emissionField, now);
  }
  emissionField.update(frameSeconds, elapsed, emissionDecayRate);
  soundscape.update(traffic.metrics, emissionField.averageEmissionIntensity);
  updateInteractionHint();

  const ctx = drawingContext;
  emissionField.draw(ctx);
  for (const road of highways) {
    road.draw(ctx);
    traffic.drawRoadTraffic(ctx, road);
  }
  traffic.drawParticles(ctx);
}

function updateEmissionConditions(dt, now) {
  const baseline = CONFIG.BASE_VEHICLE_COUNT;
  const nearCapacity = Math.max(1, traffic.capacity * 0.9 - baseline);
  const liveLoad = Math.max(0, (traffic.vehicleCount - baseline) / nearCapacity);
  const pressure = Math.max(liveLoad, traffic.metrics.congestionIntensity);
  const congested = smoothRatio(0.33, 0.84, pressure);
  const acceptingDemand = !traffic.interactionLocked && traffic.lastClickAt > 0
    && (now - traffic.lastClickAt < CONFIG.INACTIVITY_DELAY || traffic.targetVehicleCount > traffic.vehicleCount + 2);

  if (acceptingDemand || traffic.interactionLocked || traffic.vehicleCount > baseline + 1) {
    emissionRecoveryRemaining = CONFIG.EMISSION_BASELINE_RECOVERY_TIME;
  } else {
    emissionRecoveryRemaining = Math.max(0, emissionRecoveryRemaining - dt);
  }

  const recovering = smoothRatio(0, 1, emissionRecoveryRemaining);
  const quietDecay = lerp(CONFIG.NORMAL_EMISSION_DECAY_RATE, CONFIG.RECOVERY_EMISSION_DECAY_RATE, recovering);
  const decayTarget = lerp(acceptingDemand ? CONFIG.ACTIVE_EMISSION_DECAY_RATE : quietDecay, CONFIG.CONGESTED_EMISSION_DECAY_RATE, congested);
  const depositTarget = lerp(1, CONFIG.HIGH_DENSITY_EMISSION_BOOST, congested);
  const blend = -Math.expm1(-dt / CONFIG.EMISSION_RESPONSE_TIME);
  emissionDecayRate = lerp(emissionDecayRate, decayTarget, blend);
  emissionField.depositMultiplier = lerp(emissionField.depositMultiplier, depositTarget, blend);
}

function updateInteractionHint() {
  if (showingOverload === traffic.interactionLocked) return;
  showingOverload = traffic.interactionLocked;
  hintMessages[0].setAttribute('aria-hidden', String(showingOverload));
  hintMessages[1].setAttribute('aria-hidden', String(!showingOverload));
}

function mixColors(a, b, t) {
  const from = Number.parseInt(a.slice(1), 16);
  const to = Number.parseInt(b.slice(1), 16);
  const red = Math.round((from >> 16) * (1 - t) + (to >> 16) * t);
  const green = Math.round(((from >> 8) & 255) * (1 - t) + ((to >> 8) & 255) * t);
  const blue = Math.round((from & 255) * (1 - t) + (to & 255) * t);
  return `rgb(${red}, ${green}, ${blue})`;
}

function colorWithAlpha(hex, alpha) {
  const rgb = Number.parseInt(hex.slice(1), 16);
  return `rgba(${rgb >> 16}, ${(rgb >> 8) & 255}, ${rgb & 255}, ${alpha})`;
}
