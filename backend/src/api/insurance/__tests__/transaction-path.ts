import { afterEach, type Mock, spyOn } from 'bun:test';
import { insuranceOneStatement } from '../one-statement';

export function transactionPathSwitch(): { use: () => void } {
  let forced: Mock<() => boolean> | undefined;
  afterEach(() => {
    forced?.mockRestore();
    forced = undefined;
  });
  return {
    use: () => {
      forced = spyOn(insuranceOneStatement, 'applies').mockReturnValue(false);
    },
  };
}
