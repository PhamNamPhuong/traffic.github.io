const AUDIO_CONFIG = {
  MASTER_VOLUME: 0.62,
  AMBIENT_VOLUME: 0.13,
  TRAFFIC_VOLUME: 0.115,
  MOVEMENT_VOLUME: 0.23,
  EMISSION_VOLUME: 0.16,
  CONGESTION_VOLUME: 0.13,
  CLICK_VOLUME: 0.15,
  REJECTED_CLICK_VOLUME: 0.135,
  MIN_PULSE_RATE: 0.7,
  MAX_PULSE_RATE: 5.8,
  AUDIO_SMOOTHING: 0.23,
  DISTORTION_AMOUNT: 0.29,
  AUDIO_VOICE_LIMIT: 8,
};

const AUDIO_SCHEDULE = {
  intervalMs: 32,
  lookahead: 0.11,
  noteLead: 0.012,
  rejectedClickCooldown: 0.24,
  noiseSeamSeconds: 0.018,
  viewportFade: 0.14,
};

class TrafficSound {
  constructor() {
    this.context = null;
    this.resumeRequest = null;
    this.muted = false;
    this.inView = false;
    this.lastRejectedAt = -Infinity;
    this.inputs = {
      trafficDensity: 0,
      averageVehicleSpeed: 0.8,
      congestionIntensity: 0,
      averageEmissionIntensity: 0,
      interactionLocked: 0,
    };
    this.levels = { ...this.inputs };
    this.inputNames = Object.keys(this.inputs);
    this.parameterTargets = new WeakMap();
    this.rhythms = {
      traffic: { next: 0, beat: 0 },
      counterpoint: { next: 0.13, beat: 0 },
      congestion: { next: 0.22, burstRemaining: 0 },
    };
  }

  update(metrics = {}, averageEmissionIntensity) {
    this.inputs.trafficDensity = audioUnit(metrics.trafficDensity);
    this.inputs.averageVehicleSpeed = audioUnit(metrics.averageVehicleSpeed);
    this.inputs.congestionIntensity = audioUnit(metrics.congestionIntensity);
    this.inputs.averageEmissionIntensity = audioUnit(averageEmissionIntensity);
    this.inputs.interactionLocked = Number(Boolean(metrics.interactionLocked));
  }

  handleClick(accepted) {
    if (accepted && !this.resumeFromGesture()) return;
    if (!this.context || this.muted || (!accepted && this.context.state !== 'running')) return;

    const now = this.context.currentTime;
    const at = now + AUDIO_SCHEDULE.noteLead;
    if (accepted) {
      const voices = this.feedback.acceptedVoices;
      const voice = voices.find((candidate) => candidate.busyUntil <= at)
        ?? voices.reduce((first, candidate) => candidate.busyUntil < first.busyUntil ? candidate : first);
      this.playVoice(voice, at, {
        frequency: 680, endFrequency: 442, duration: 0.085,
        amplitude: AUDIO_CONFIG.CLICK_VOLUME, cutoff: 2050, pan: 0.04,
      });
    } else if (now - this.lastRejectedAt >= AUDIO_SCHEDULE.rejectedClickCooldown) {
      this.lastRejectedAt = now;
      this.playVoice(this.feedback.rejected, at, {
        frequency: 180, endFrequency: 101, duration: 0.135,
        amplitude: AUDIO_CONFIG.REJECTED_CLICK_VOLUME, cutoff: 455, pan: -0.04,
      });
    }
  }

  setMuted(muted) {
    const preference = Boolean(muted);
    if (this.muted === preference) return;
    this.muted = preference;
    this.fadeMaster(0.028);
  }

  setInView(inView) {
    const visible = Boolean(inView);
    if (this.inView === visible) return;
    this.inView = visible;
    this.fadeMaster(AUDIO_SCHEDULE.viewportFade);
  }

  fadeMaster(timeConstant) {
    if (!this.context) return;
    const now = this.context.currentTime;
    this.master.gain.cancelScheduledValues(now);
    this.master.gain.setTargetAtTime(this.masterVolume(), now, timeConstant);
  }

  masterVolume() {
    return this.inView && !this.muted ? AUDIO_CONFIG.MASTER_VOLUME : 0;
  }

  resumeFromGesture() {
    if (!this.context) {
      const Context = window.AudioContext || window.webkitAudioContext;
      let sharedContext;
      try {
        // p5.sound creates its context when loaded. Reuse it only if the host already loaded it.
        sharedContext = window.p5?.instance?.getAudioContext?.();
        if (!sharedContext && !Context) return false;
        this.context = sharedContext ?? new Context({ latencyHint: 'interactive' });
        this.buildGraph(sharedContext ? window.p5.soundOut?.input : undefined);
        Object.assign(this.levels, this.inputs);
        this.lastSchedule = this.context.currentTime;
        window.setInterval(() => this.schedule(), AUDIO_SCHEDULE.intervalMs);
      } catch {
        if (!sharedContext) this.context?.close().catch(() => {});
        this.context = null;
        return false;
      }
    }

    if (this.context.state !== 'running' && !this.resumeRequest) {
      this.resumeRequest = this.context.resume().catch(() => {}).finally(() => { this.resumeRequest = null; });
    }
    return true;
  }

  buildGraph(output = this.context.destination) {
    const ctx = this.context;
    this.bus = ctx.createGain();
    this.compressor = ctx.createDynamicsCompressor();
    this.compressor.threshold.value = -17;
    this.compressor.knee.value = 20;
    this.compressor.ratio.value = 4;
    this.compressor.attack.value = 0.008;
    this.compressor.release.value = 0.19;
    this.master = this.createGain(this.masterVolume(), output);
    this.bus.connect(this.compressor);
    this.compressor.connect(this.master);

    this.noiseBuffer = this.createNoiseBuffer();
    this.buildInfrastructure();
    this.buildMovement();
    this.buildEmissions();
    this.buildCongestion();

    this.pulseModulator = this.createTone('sine', 37);
    this.voices = Array.from({ length: Math.max(1, Math.floor(AUDIO_CONFIG.AUDIO_VOICE_LIMIT)) }, () => this.createVoice('triangle', true));
    const acceptedVoices = Array.from({ length: 3 }, () => this.createVoice('triangle'));
    this.feedback = { accepted: acceptedVoices[0], acceptedVoices, rejected: this.createVoice('triangle') };
  }

  buildInfrastructure() {
    const pan = this.createPan(-0.12, this.bus);
    const level = this.createGain(0, pan);
    const filter = this.createFilter('lowpass', 365, 0.5, level);
    const fundamental = this.createTone('sine', 55, this.createGain(0.57, filter));
    const octave = this.createTone('triangle', 110, this.createGain(0.23, filter));
    const harmonic = this.createTone('sine', 165, this.createGain(0.10, filter));
    this.infrastructure = { level, fundamental, octave, harmonic, pan };
  }

  buildMovement() {
    const pan = this.createPan(0.10, this.bus);
    const level = this.createGain(0, pan);
    const lowPass = this.createFilter('lowpass', 620, 0.75, level);
    const highPass = this.createFilter('highpass', 125, 0.55, lowPass);
    this.startNoise(highPass, 0);

    const modulationDepth = this.createGain(0);
    modulationDepth.connect(level.gain);
    const modulation = this.createTone('triangle', 2, modulationDepth);
    this.movement = { level, pan, lowPass, modulation, modulationDepth };
  }

  buildEmissions() {
    const pan = this.createPan(-0.05, this.bus);
    const level = this.createGain(0, pan);
    const clean = this.createGain(1, level);
    const dirty = this.createGain(0, level);
    const shaper = this.context.createWaveShaper();
    shaper.curve = this.distortionCurve();
    shaper.oversample = '2x';
    shaper.connect(dirty);

    const filter = this.createFilter('lowpass', 740, 0.6, clean);
    filter.connect(shaper);
    const noise = this.createGain(0, filter);
    const band = this.createFilter('bandpass', 700, 0.68, noise);
    this.startNoise(band, 0.73);

    const body = this.createGain(0, filter);
    const harmonic = this.createGain(0, filter);
    const beating = this.createGain(0, filter);
    this.createTone('sine', 137.5, body);
    const saw = this.createTone('sawtooth', 165.3, harmonic);
    const detuned = this.createTone('triangle', 170.1, beating);
    this.emissions = { level, pan, clean, dirty, noise, band, filter, body, harmonic, beating, saw, detuned };
  }

  buildCongestion() {
    const pan = this.createPan(0.05, this.bus);
    const level = this.createGain(0, pan);
    const filter = this.createFilter('lowpass', 174, 0.62, level);
    this.createTone('sine', 47, this.createGain(0.60, filter));
    const beating = this.createTone('triangle', 50.6, this.createGain(0.45, filter));
    this.congestion = { level, pan, beating };
  }

  createVoice(wave, modulated = false) {
    const pan = this.createPan(0, this.bus);
    const envelope = this.createGain(0, pan);
    const filter = this.createFilter('lowpass', 1000, 0.65, envelope);
    const tone = this.createTone(wave, 150, filter);
    let modulationDepth = null;
    if (modulated) {
      modulationDepth = this.createGain(0);
      this.pulseModulator.connect(modulationDepth);
      modulationDepth.connect(tone.frequency);
    }
    return { envelope, filter, pan, frequency: tone.frequency, modulationDepth, busyUntil: 0 };
  }

  createGain(value, target) {
    const node = this.context.createGain();
    node.gain.value = value;
    if (target) node.connect(target);
    return node;
  }

  createTone(type, frequency, target) {
    const oscillator = this.context.createOscillator();
    oscillator.type = type;
    oscillator.frequency.value = frequency;
    if (target) oscillator.connect(target);
    oscillator.start();
    return oscillator;
  }

  createFilter(type, frequency, quality, target) {
    const filter = this.context.createBiquadFilter();
    filter.type = type;
    filter.frequency.value = frequency;
    filter.Q.value = quality;
    filter.connect(target);
    return filter;
  }

  createPan(position, target) {
    const node = this.context.createStereoPanner ? this.context.createStereoPanner() : this.context.createGain();
    if (node.pan) node.pan.value = position;
    node.connect(target);
    return node;
  }

  createNoiseBuffer() {
    const sampleRate = this.context.sampleRate;
    const buffer = this.context.createBuffer(1, Math.ceil(sampleRate * 3.1), sampleRate);
    const samples = buffer.getChannelData(0);
    let body = 0;
    let deep = 0;
    for (let index = 0; index < samples.length; index++) {
      const white = audioRange(-1, 1);
      body = 0.945 * body + white * 0.150;
      deep = 0.987 * deep + white * 0.065;
      samples[index] = white * 0.41 + body * 0.46 + deep * 0.37;
    }
    // Crossfade the noise buffer's head with the continuation after its loop end.
    const seam = Math.floor(sampleRate * AUDIO_SCHEDULE.noiseSeamSeconds);
    for (let index = 0; index < seam; index++) {
      const end = samples.length - seam + index;
      const blend = index / Math.max(1, seam - 1);
      samples[index] = samples[end] * (1 - blend) + samples[index] * blend;
    }
    return buffer;
  }

  startNoise(target, offset) {
    const source = this.context.createBufferSource();
    source.buffer = this.noiseBuffer;
    source.loop = true;
    source.loopEnd = (source.buffer.length - Math.floor(source.buffer.sampleRate * AUDIO_SCHEDULE.noiseSeamSeconds)) / source.buffer.sampleRate;
    source.connect(target);
    source.start(this.context.currentTime, offset);
  }

  distortionCurve() {
    const curve = new Float32Array(1025);
    const saturation = Math.tanh(2.3);
    for (let index = 0; index < curve.length; index++) {
      const input = (index * 2) / (curve.length - 1) - 1;
      curve[index] = Math.tanh(input * 2.3) / saturation;
    }
    return curve;
  }

  schedule() {
    if (this.context.state !== 'running') return;
    const now = this.context.currentTime;
    const smoothing = Math.max(0.025, AUDIO_CONFIG.AUDIO_SMOOTHING);
    const elapsed = Math.min(0.35, now - this.lastSchedule);
    const blend = -Math.expm1(-Math.max(0, elapsed) / smoothing);
    this.lastSchedule = now;
    for (const name of this.inputNames) this.levels[name] += (this.inputs[name] - this.levels[name]) * blend;

    const { trafficDensity: density, averageVehicleSpeed: speed, congestionIntensity: congestion, interactionLocked: locked } = this.levels;
    const stress = Math.max(congestion, locked * 0.82);
    this.shapeLayers(now, smoothing, density, speed, stress);
    this.scheduleTraffic(now, density, speed, stress);
    this.scheduleCongestion(now, stress);
  }

  shapeLayers(now, smoothing, density, speed, stress) {
    const approach = (param, value) => {
      if (!param) return;
      const previous = this.parameterTargets.get(param);
      const resolution = Math.max(0.0002, Math.abs(value) * 0.001);
      if (previous !== undefined && Math.abs(previous - value) < resolution) return;

      this.parameterTargets.set(param, value);
      param.setTargetAtTime(value, now, smoothing);
    };
    const infrastructure = this.infrastructure;
    const variation = Math.sin(now * 0.16) * 0.4 + Math.sin(now * 0.057) * 0.8;
    approach(infrastructure.level.gain, AUDIO_CONFIG.AMBIENT_VOLUME * (0.94 + 0.06 * Math.sin(now * 0.41)));
    approach(infrastructure.fundamental.frequency, 55 + variation);
    approach(infrastructure.octave.frequency, 110 + variation * 1.6);
    approach(infrastructure.harmonic.frequency, 165 + variation * 1.9);
    approach(infrastructure.pan.pan, -0.12 + Math.sin(now * 0.14) * 0.08);

    const movement = this.movement;
    const flow = AUDIO_CONFIG.MOVEMENT_VOLUME * (0.29 + speed * 0.58) * (0.66 + density * 0.34);
    approach(movement.level.gain, flow);
    approach(movement.lowPass.frequency, 360 + 1090 * speed);
    approach(movement.modulation.frequency, 0.75 + (1 - speed) * 6.2);
    approach(movement.modulationDepth.gain, flow * (0.08 + (1 - speed) * 0.77));
    approach(movement.pan.pan, 0.12 + Math.sin(now * 0.22) * 0.14);

    const emission = Math.pow(this.levels.averageEmissionIntensity, 0.84);
    const emissions = this.emissions;
    const grit = audioUnit(AUDIO_CONFIG.DISTORTION_AMOUNT) * emission * emission;
    approach(emissions.level.gain, AUDIO_CONFIG.EMISSION_VOLUME * (0.18 + 0.82 * emission));
    approach(emissions.noise.gain, emission * (0.30 + emission * 0.77));
    approach(emissions.band.frequency, 495 + 1030 * emission);
    approach(emissions.filter.frequency, 560 + 1420 * emission);
    approach(emissions.body.gain, emission * 0.27);
    approach(emissions.harmonic.gain, emission * emission * 0.16);
    approach(emissions.beating.gain, emission * emission * 0.12);
    approach(emissions.saw.frequency, 165.3 + 1.4 * emission + Math.sin(now * 0.31) * 0.5);
    approach(emissions.detuned.frequency, 169.6 + 3.7 * emission);
    approach(emissions.clean.gain, 1 - grit);
    approach(emissions.dirty.gain, grit);
    approach(emissions.pan.pan, -0.12 + Math.sin(now * 0.11) * 0.12);

    const pressure = audioUnit((stress - 0.15) / 0.85);
    approach(this.congestion.level.gain, AUDIO_CONFIG.CONGESTION_VOLUME * pressure ** 1.4 * 0.65);
    approach(this.congestion.beating.frequency, 48.8 + pressure * 3.8);
    approach(this.congestion.pan.pan, Math.sin(now * 0.37) * 0.14);
  }

  scheduleTraffic(now, density, speed, stress) {
    const { traffic, counterpoint } = this.rhythms;
    const pulseRate = Math.max(0.1, AUDIO_CONFIG.MIN_PULSE_RATE + (AUDIO_CONFIG.MAX_PULSE_RATE - AUDIO_CONFIG.MIN_PULSE_RATE) * density ** 1.3);
    const lead = now + AUDIO_SCHEDULE.noteLead;
    const horizon = now + AUDIO_SCHEDULE.lookahead;
    traffic.next = Math.max(traffic.next, lead);
    while (traffic.next < horizon) {
      const accent = traffic.beat++ % 4 === 0 ? 1 : 0.72;
      const frequency = 192 + 85 * speed + audioRange(-12, 12);
      if (Math.random() > stress * 0.22) {
        this.playPulse(traffic.next, {
          frequency, endFrequency: frequency * 0.73, duration: audioRange(0.068, 0.126),
          amplitude: AUDIO_CONFIG.TRAFFIC_VOLUME * accent * (0.48 + 0.38 * density),
          cutoff: 790 + speed * 620, pan: audioRange(-0.64, 0.64), modulation: 1 + density * 3,
        });
      }
      traffic.next += Math.max(0.067, audioRange(0.90 - stress * 0.14, 1.10 + stress * 0.24) / pulseRate);
    }

    const complexity = audioUnit((density - 0.32) / 0.68);
    if (complexity <= 0.01) {
      counterpoint.next = horizon + 0.09;
      return;
    }

    counterpoint.next = Math.max(counterpoint.next, lead);
    while (counterpoint.next < horizon) {
      const frequency = 128 + (counterpoint.beat++ % 3) * 31;
      this.playPulse(counterpoint.next, {
        frequency, endFrequency: frequency * 0.82, duration: audioRange(0.065, 0.102),
        amplitude: AUDIO_CONFIG.TRAFFIC_VOLUME * complexity * audioRange(0.33, 0.60),
        cutoff: 820 + 350 * density, pan: audioRange(-0.78, 0.78), modulation: 5 + 5 * complexity,
      });
      counterpoint.next += Math.max(0.07, audioRange(0.87, 1.13) / (pulseRate * (0.47 + 0.69 * complexity)));
    }
  }

  scheduleCongestion(now, stress) {
    const clock = this.rhythms.congestion;
    const pressure = audioUnit((stress - 0.24) / 0.76);
    const horizon = now + AUDIO_SCHEDULE.lookahead;
    if (pressure <= 0.02) {
      clock.next = horizon;
      clock.burstRemaining = 0;
      return;
    }

    clock.next = Math.max(clock.next, now + AUDIO_SCHEDULE.noteLead);
    while (clock.next < horizon) {
      if (!clock.burstRemaining) clock.burstRemaining = 1 + Math.floor(audioRange(1, 2 + pressure * 2.2));
      const frequency = audioRange(80, 140) + pressure * 8;
      this.playPulse(clock.next, {
        frequency, endFrequency: frequency * audioRange(0.66, 0.86), duration: audioRange(0.082, 0.156),
        amplitude: AUDIO_CONFIG.CONGESTION_VOLUME * pressure * audioRange(0.42, 0.83),
        cutoff: audioRange(350, 735), pan: audioRange(-0.52, 0.52), modulation: 5.4 + pressure * 12.5,
      });
      clock.burstRemaining--;
      clock.next += clock.burstRemaining ? audioRange(0.079, 0.22) : audioRange(0.50, 1.07) * (1.25 - pressure * 0.48);
    }
  }

  playPulse(at, note) {
    const voice = this.voices.find((candidate) => candidate.busyUntil <= at);
    if (voice) this.playVoice(voice, at, note);
  }

  playVoice(voice, at, note) {
    if (note.amplitude <= 0) return;
    const end = at + note.duration;
    const gain = voice.envelope.gain;
    if (voice.busyUntil > at) {
      const release = Math.max(this.context.currentTime, at - 0.007);
      if (gain.cancelAndHoldAtTime) gain.cancelAndHoldAtTime(release);
      else gain.cancelScheduledValues(release);
      gain.linearRampToValueAtTime(0, at);
      voice.frequency.cancelScheduledValues(at);
    }
    voice.frequency.setValueAtTime(note.frequency, at);
    voice.frequency.exponentialRampToValueAtTime(note.endFrequency, end);
    voice.filter.frequency.setValueAtTime(note.cutoff, at);
    voice.pan.pan?.setValueAtTime(note.pan, at);
    voice.modulationDepth?.gain.setValueAtTime(note.modulation ?? 0, at);
    gain.setValueAtTime(0, at);
    gain.linearRampToValueAtTime(note.amplitude, at + 0.006);
    gain.exponentialRampToValueAtTime(Math.min(0.0001, note.amplitude * 0.03), end);
    gain.setValueAtTime(0, end + 0.004);
    voice.busyUntil = end + 0.006;
  }
}

function audioUnit(value) {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

function audioRange(min, max) {
  return min + Math.random() * (max - min);
}
