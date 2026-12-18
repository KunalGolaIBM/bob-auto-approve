// Runs when the extension is uninstalled ("vscode:uninstall"): put Bob's settings back.
import { uninstallFromBob } from "./bobSettings";
try {
  uninstallFromBob();
} catch {
  /* never fail an uninstall */
}
