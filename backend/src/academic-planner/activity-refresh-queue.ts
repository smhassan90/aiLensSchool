import { activityRefreshFailureNote } from './saved-activity-plan';

export type ActivityRefreshChapter = {
  id: string;
  title: string;
  hadShowable: boolean;
};

export type ActivityRefreshOutcome = { status: 'showable' } | { status: 'rejected'; reason: string };

/**
 * Refresh library chapters one at a time.
 * A timeout or a rejected activity does not stop later chapters.
 * A showable card already on the day is left in place when the new attempt fails.
 */
export async function refreshActivityChaptersInOrder(
  chapters: ActivityRefreshChapter[],
  hooks: {
    refresh: (chapter: ActivityRefreshChapter) => Promise<ActivityRefreshOutcome>;
    onFailure: (chapter: ActivityRefreshChapter, note: string) => Promise<void>;
  },
): Promise<void> {
  for (const chapter of chapters) {
    let lastError: unknown = null;
    let settled = false;
    for (let attempt = 0; attempt < 2 && !settled; attempt += 1) {
      try {
        const outcome = await hooks.refresh(chapter);
        if (outcome.status === 'showable') {
          settled = true;
          break;
        }
        lastError = new Error(outcome.reason);
      } catch (error) {
        lastError = error;
      }
    }
    if (settled || chapter.hadShowable) continue;
    await hooks.onFailure(chapter, activityRefreshFailureNote(chapter.title, lastError));
  }
}

/**
 * The calendar is returned to the caller before later chapter refreshes finish.
 */
export function calendarThenActivityRefresh<T>(
  calendar: T,
  refresh: () => Promise<void>,
): { body: T; refresh: Promise<void> } {
  const pending = refresh();
  return { body: calendar, refresh: pending };
}
