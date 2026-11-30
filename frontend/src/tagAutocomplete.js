/**
 * Pure helper: return matching, unused tag suggestions for the active comma-separated token.
 */
export function filterTagSuggestions(inputValue, availableTags = [], { maxResults = 8 } = {}) {
    const raw = String(inputValue ?? "");
    const parts = raw.split(",");
    const activeToken = parts[parts.length - 1].trim().toLowerCase();
    const usedSet = new Set(
        parts
            .slice(0, -1)
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean),
    );

    const seen = new Set();
    const prefixMatches = [];
    const substringMatches = [];

    for (const candidate of availableTags || []) {
        const tag = String(candidate || "").trim();
        if (!tag) continue;
        const lower = tag.toLowerCase();
        if (usedSet.has(lower) || seen.has(lower)) continue;
        seen.add(lower);

        if (!activeToken) {
            prefixMatches.push(tag);
        } else if (lower.startsWith(activeToken)) {
            prefixMatches.push(tag);
        } else if (lower.includes(activeToken)) {
            substringMatches.push(tag);
        }
    }

    const collatorCompare = (a, b) => a.localeCompare(b, undefined, { sensitivity: "base" });
    prefixMatches.sort(collatorCompare);
    substringMatches.sort(collatorCompare);

    return prefixMatches.concat(substringMatches).slice(0, maxResults);
}

/**
 * Replace only the active final comma-separated segment with the chosen tag
 * and append a trailing comma + space for rapid multi-tag entry.
 */
export function applyTagSuggestion(inputValue, selectedTag) {
    const cleanTag = String(selectedTag || "").trim();
    if (!cleanTag) return String(inputValue ?? "");

    const parts = String(inputValue ?? "")
        .split(",")
        .slice(0, -1)
        .map((t) => t.trim())
        .filter(Boolean);

    const seen = new Set();
    const deduped = [];
    for (const item of [...parts, cleanTag]) {
        const lower = item.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        deduped.push(item);
    }

    return `${deduped.join(", ")}, `;
}

/**
 * Attach an interactive keyboard + mouse autocomplete dropdown to a comma-separated tag input.
 * Expects inputEl.parentElement to be `relative`.
 */
export function attachTagAutocomplete(inputEl, { getTags, onChange } = {}) {
    if (!inputEl || !inputEl.parentElement) return null;

    inputEl.setAttribute("autocomplete", "off");
    inputEl.setAttribute("role", "combobox");
    inputEl.setAttribute("aria-autocomplete", "list");
    inputEl.setAttribute("aria-expanded", "false");

    const dropdown = document.createElement("div");
    dropdown.className =
        "tag-autocomplete-dropdown hidden absolute left-0 right-0 top-full mt-1 z-50 max-h-48 overflow-y-auto rounded-lg bg-surface-container-highest border border-white/15 shadow-2xl py-1";
    dropdown.setAttribute("role", "listbox");
    inputEl.parentElement.appendChild(dropdown);

    let isOpen = false;
    let currentMatches = [];
    let activeIndex = -1;

    function close() {
        isOpen = false;
        activeIndex = -1;
        currentMatches = [];
        dropdown.innerHTML = "";
        dropdown.classList.add("hidden");
        inputEl.setAttribute("aria-expanded", "false");
    }

    function selectMatch(tag) {
        inputEl.value = applyTagSuggestion(inputEl.value, tag);
        close();
        onChange?.();
        inputEl.focus();
        refresh();
    }

    function updateHighlight() {
        const items = dropdown.querySelectorAll("[data-tag-option]");
        items.forEach((btn, idx) => {
            const active = idx === activeIndex;
            btn.classList.toggle("bg-primary/20", active);
            btn.classList.toggle("text-primary", active);
            btn.classList.toggle("text-white/85", !active);
            btn.setAttribute("aria-selected", String(active));
            if (active && typeof btn.scrollIntoView === "function") {
                btn.scrollIntoView({ block: "nearest" });
            }
        });
    }

    function refresh() {
        const tags = typeof getTags === "function" ? getTags() : [];
        currentMatches = filterTagSuggestions(inputEl.value, tags);
        if (currentMatches.length === 0) {
            close();
            return;
        }

        isOpen = true;
        activeIndex = 0;
        dropdown.innerHTML = "";
        currentMatches.forEach((tag, idx) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.dataset.tagOption = tag;
            btn.setAttribute("role", "option");
            btn.className =
                "w-full text-left px-3.5 py-2 text-xs font-bold uppercase tracking-wider hover:bg-primary/15 hover:text-primary transition-colors cursor-pointer flex items-center justify-between gap-2";

            const nameSpan = document.createElement("span");
            nameSpan.textContent = tag;
            btn.appendChild(nameSpan);

            btn.addEventListener("mousedown", (e) => {
                e.preventDefault();
                selectMatch(tag);
            });
            btn.addEventListener("mouseenter", () => {
                activeIndex = idx;
                updateHighlight();
            });
            dropdown.appendChild(btn);
        });

        dropdown.classList.remove("hidden");
        inputEl.setAttribute("aria-expanded", "true");
        updateHighlight();
    }

    inputEl.addEventListener("focus", refresh);
    inputEl.addEventListener("input", refresh);
    inputEl.addEventListener("blur", () => {
        setTimeout(() => close(), 120);
    });
    inputEl.addEventListener("keydown", (e) => {
        if (!isOpen || currentMatches.length === 0) {
            if (e.key === "ArrowDown") {
                refresh();
            }
            return;
        }

        if (e.key === "ArrowDown") {
            e.preventDefault();
            activeIndex = (activeIndex + 1) % currentMatches.length;
            updateHighlight();
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            activeIndex = (activeIndex - 1 + currentMatches.length) % currentMatches.length;
            updateHighlight();
        } else if (e.key === "Enter" || e.key === "Tab") {
            if (activeIndex >= 0 && activeIndex < currentMatches.length) {
                e.preventDefault();
                selectMatch(currentMatches[activeIndex]);
            }
        } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            close();
        }
    });

    return { refresh, close };
}
