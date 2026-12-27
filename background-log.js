// Takes a finished line and nothing else. A captured request can hold passwords and tokens, and the
// console keeps what it is given after Clear Events, so no message or event is ever passed here.
export function logWithTimestamp(message) {
	console.log(`[${new Date().toISOString()}] ${message}`);
}
