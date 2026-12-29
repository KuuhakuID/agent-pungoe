import * as googleGenAiApi from "@earendil-works/pi-ai/api/google-generative-ai";

declare global {
  interface Window {
    acodeAiGoogleGenAiApi?: typeof googleGenAiApi;
  }
}

window.acodeAiGoogleGenAiApi = googleGenAiApi;
