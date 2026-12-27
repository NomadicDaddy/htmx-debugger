/* exported dropOldestOccurrences, droppedNotice */
// The bound on the panel's history. The content script limits how fast events come in, not how many
// pile up on a page that stays open, so the panel keeps the newest ones and says how many it dropped.
// panel.html loads this before panel.js, which holds the store.
const MAX_OCCURRENCES = 1000;

function oldestEntry(groups) {
	let oldest = null;
	for (const [groupName, events] of Object.entries(groups)) {
		for (const entry of events) {
			if (oldest === null || entry.timestamps[0] < oldest.entry.timestamps[0]) oldest = { groupName, entry };
		}
	}
	return oldest;
}

// Takes the oldest occurrences out of the groups until MAX_OCCURRENCES are left, whichever group they
// are in, and returns how many it took. A folded entry loses its oldest timestamp; an entry without
// one left goes, and so does a group without entries.
function dropOldestOccurrences(groups) {
	const entries = Object.values(groups).flat();
	const excess = entries.reduce((total, entry) => total + entry.timestamps.length, 0) - MAX_OCCURRENCES;
	for (let dropped = 0; dropped < excess; dropped++) {
		const { groupName, entry } = oldestEntry(groups);
		entry.timestamps.shift();
		if (entry.timestamps.length > 0) continue;
		groups[groupName].splice(groups[groupName].indexOf(entry), 1);
		if (groups[groupName].length === 0) delete groups[groupName];
	}
	return Math.max(excess, 0);
}

function droppedNotice(dropped) {
	const were = dropped === 1 ? 'older event was' : 'older events were';
	return `The panel keeps the newest ${MAX_OCCURRENCES.toLocaleString('en-US')} events. ${dropped.toLocaleString('en-US')} ${were} dropped.`;
}
