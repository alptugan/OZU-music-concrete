const PURE_TONE_POOL = {
    adjectives: [
        "Harmonic",
        "Subharmonic",
        "Standing",
        "Phase",
        "Sine",
        "Carrier",
        "Spectral",
        "Interference",
        "Damped",
        "Modulated",
        "Chromatic",
        "Stationary",
        "Tonal",
        "Beating",
        "Filtered",
        "Resonant",
    ],
    nouns: [
        "Drift",
        "Lattice",
        "Threshold",
        "Fold",
        "Mirror",
        "Horizon",
        "Node",
        "Continuum",
        "Pulse",
        "Grid",
        "Contour",
        "Axis",
        "Spectrum",
        "Interval",
        "Oscillation",
        "Field",
    ],
};

const SOUNDSCAPE_POOL = {
    adjectives: [
        "Distant",
        "Nocturnal",
        "Submerged",
        "Rainwashed",
        "Hollow",
        "Windborne",
        "Coastal",
        "Transit",
        "Overcast",
        "Muted",
        "Underpass",
        "Ambient",
        "Low-Tide",
        "Twilight",
        "Echoing",
        "Open-Air",
    ],
    nouns: [
        "Corridor",
        "Harbor",
        "Platform",
        "Concrete",
        "Reverb",
        "Airflow",
        "Canopy",
        "Stairwell",
        "Passage",
        "Shoreline",
        "Atrium",
        "Crosswalk",
        "Courtyard",
        "Skyline",
        "Tunnel",
        "Pavilion",
    ],
};

const CONCRETE_POOL = {
    adjectives: [
        "Fractured",
        "Metallic",
        "Magnetic",
        "Tactile",
        "Suspended",
        "Granular",
        "Acousmatic",
        "Folded",
        "Brushed",
        "Hollow",
        "Kinetic",
        "Filtered",
        "Static",
        "Refracted",
        "Spliced",
        "Oxidized",
    ],
    nouns: [
        "Resonance",
        "Texture",
        "Impulse",
        "Chamber",
        "Overtones",
        "Loop",
        "Splice",
        "Friction",
        "Grain",
        "Surface",
        "Shadow",
        "Cadence",
        "Filament",
        "Decay",
        "Trace",
        "Fragment",
    ],
};

const ROMANS = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII"];
const STUDY_LABELS = ["Study", "Etude", "Sketch"];

function pick(arr) {
    return arr[Math.floor(Math.random() * arr.length)];
}

function selectWordBank(tags) {
    const tagStr = (Array.isArray(tags) ? tags : [])
        .map((t) => String(t).toLowerCase())
        .join(" ");

    const adjectives = [...CONCRETE_POOL.adjectives];
    const nouns = [...CONCRETE_POOL.nouns];
    let hasSpecific = false;

    if (/(?:pure|tone|synth|sine|osc|electronic|granular)/.test(tagStr)) {
        adjectives.push(...PURE_TONE_POOL.adjectives, ...PURE_TONE_POOL.adjectives);
        nouns.push(...PURE_TONE_POOL.nouns, ...PURE_TONE_POOL.nouns);
        hasSpecific = true;
    }

    if (/(?:soundscape|environment|field|urban|nature|ambient)/.test(tagStr)) {
        adjectives.push(...SOUNDSCAPE_POOL.adjectives, ...SOUNDSCAPE_POOL.adjectives);
        nouns.push(...SOUNDSCAPE_POOL.nouns, ...SOUNDSCAPE_POOL.nouns);
        hasSpecific = true;
    }

    if (!hasSpecific) {
        adjectives.push(...PURE_TONE_POOL.adjectives, ...SOUNDSCAPE_POOL.adjectives);
        nouns.push(...PURE_TONE_POOL.nouns, ...SOUNDSCAPE_POOL.nouns);
    }

    return { adjectives, nouns };
}

function buildCandidate({ adjectives, nouns }) {
    const template = Math.floor(Math.random() * 3);
    const adj = pick(adjectives);
    const noun = pick(nouns);

    if (template === 0) {
        return `${adj} ${noun}`;
    }
    if (template === 1) {
        return `${adj} ${noun} ${pick(ROMANS)}`;
    }
    const useNumber = Math.random() < 0.5;
    if (useNumber) {
        const num = String(Math.floor(Math.random() * 12) + 1).padStart(2, "0");
        return `${noun} ${pick(STUDY_LABELS)} ${num}`;
    }
    return `${noun} No. ${Math.floor(Math.random() * 9) + 1}`;
}

/**
 * Generate an exhibition-grade sonic-archive pseudo title tailored to the track's tags.
 */
export function generatePseudoTitle({ tags = [], exclude = new Set() } = {}) {
    const excluded = new Set(
        Array.from(exclude || [])
            .map((t) => String(t || "").trim().toLowerCase())
            .filter(Boolean),
    );

    const bank = selectWordBank(tags);
    let candidate = "";

    for (let attempt = 0; attempt < 30; attempt++) {
        const next = buildCandidate(bank).slice(0, 60);
        candidate = next;
        if (!excluded.has(next.toLowerCase())) {
            return next;
        }
    }

    const fallbackNum = Math.floor(Math.random() * 90) + 10;
    return `${candidate} (${fallbackNum})`.slice(0, 60);
}
