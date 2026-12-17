/** Where releases are published. The helper (cli/src) and the extension both read it from here. */

export const RELEASE_REPO = "Students-of-Local/local-studio-use";

/** A release is the tag browser-v<x.y.z>, built by .github/workflows/browser-release.yml. */
export const RELEASE_TAG_PREFIX = "browser-v";

export const SOURCE_URL = `https://github.com/${RELEASE_REPO}`;

/** Where a person gets the Local Studio app, which brings the helper. The app has its own repository. */
export const APP_DOWNLOAD_URL = "https://github.com/Students-of-Local/local-studio/releases";

/** Every release of ours, newest first. */
export const RELEASES_URL = `https://github.com/${RELEASE_REPO}/releases?q=${RELEASE_TAG_PREFIX}`;
