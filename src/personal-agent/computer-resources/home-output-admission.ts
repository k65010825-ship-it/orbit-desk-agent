import { OutputAdmission } from '../../agent-output-parser.js';
import {
  assertComputerHomeFence,
  type ComputerHomeFence,
} from './home-store.js';

/** Server-only adapter. Callers must bind the same fence to the writer and use
 * onDenied to stop it; the runner must still reconcile the Docker outcome. */
export function homeOutputAdmission(
  fence: ComputerHomeFence,
  onDenied: () => void,
  authorize?: () => void,
): OutputAdmission {
  return new OutputAdmission(() => {
    assertComputerHomeFence(fence);
    authorize?.();
    return true;
  }, onDenied);
}
