import assert from "node:assert/strict";
import test from "node:test";
import { applyTagSuggestion, filterTagSuggestions } from "../../frontend/src/tagAutocomplete.js";

const SAMPLE_TAGS = [
    "Acousmatic",
    "Environmental",
    "Field Recording",
    "Music Concrete",
    "Political",
    "Pure Tone",
    "Social",
    "Soundscape",
];

test("filterTagSuggestions prioritizes prefix matches and excludes already-entered tags", () => {
    // Prefix match ("Pure Tone") comes before any substring matches
    const puMatches = filterTagSuggestions("Soundscape, pu", SAMPLE_TAGS);
    assert.deepEqual(puMatches, ["Pure Tone"]);

    // Case-insensitive duplicate exclusion for already entered tags
    const afterComma = filterTagSuggestions("pure tone,  soundscape, ", SAMPLE_TAGS);
    assert.ok(!afterComma.includes("Pure Tone"));
    assert.ok(!afterComma.includes("Soundscape"));
    assert.ok(afterComma.includes("Acousmatic"));
    assert.ok(afterComma.includes("Field Recording"));

    // Prefix vs substring ordering ("so" -> Social, Soundscape)
    const soMatches = filterTagSuggestions("so", ["Electroacoustic", "Soundscape", "Social", "Resonant"]);
    assert.deepEqual(soMatches, ["Social", "Soundscape", "Resonant"]);

    // Empty input lists sorted unused tags up to maxResults
    const initial = filterTagSuggestions("", SAMPLE_TAGS, { maxResults: 3 });
    assert.deepEqual(initial, ["Acousmatic", "Environmental", "Field Recording"]);
});

test("applyTagSuggestion replaces only the active trailing token and dedupes", () => {
    assert.equal(applyTagSuggestion("pu", "Pure Tone"), "Pure Tone, ");
    assert.equal(applyTagSuggestion("Music Concrete, sound", "Soundscape"), "Music Concrete, Soundscape, ");
    assert.equal(applyTagSuggestion("Pure Tone, pure", "Pure Tone"), "Pure Tone, ");
});
