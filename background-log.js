export function logWithTimestamp(message, data) {
	console.log(`[${new Date().toISOString()}] ${message}`, data);
}
