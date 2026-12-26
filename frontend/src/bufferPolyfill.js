/**
 * Installs the Buffer polyfill before any module that uses the Stellar SDK is
 * evaluated. This module must stay the first import in `main.jsx`.
 */
import { Buffer } from "buffer";

globalThis.Buffer = Buffer;
