/// <reference types="w3c-web-usb" />

// See https://svelte.dev/docs/kit/types#app.d.ts
// for information about these interfaces
declare global {
	/** Full git commit of this build, or "dev" (set in vite.config.ts). */
	const __APP_COMMIT__: string;
	/** ISO time of this build. */
	const __APP_BUILT_AT__: string;

	namespace App {
		// interface Error {}
		// interface Locals {}
		// interface PageData {}
		// interface PageState {}
		// interface Platform {}
	}
}

export {};
