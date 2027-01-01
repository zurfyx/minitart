/**
 * `work`, one run at a time. Asked for while it runs, it runs once more, since what it looks at may
 * have changed after it looked: whoever asked waits for that run.
 */
export function oneAtATime(work: () => Promise<void>): () => Promise<void> {
  let going: Promise<void> | null = null;
  let again = false;
  const runs = async () => {
    for (;;) {
      again = false;
      try {
        await work();
      } catch (error) {
        // The run asked for meanwhile says how things are now.
        if (!again) throw error;
      }
      if (!again) return;
    }
  };
  return () => {
    if (going !== null) {
      again = true;
      return going;
    }
    going = runs().finally(() => {
      going = null;
    });
    return going;
  };
}
