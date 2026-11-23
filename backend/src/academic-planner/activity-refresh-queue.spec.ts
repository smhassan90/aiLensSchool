import { calendarThenActivityRefresh, refreshActivityChaptersInOrder } from './activity-refresh-queue';
import { activityDayNotes, generatingActivityNote } from './saved-activity-plan';

describe('activity refresh queue', () => {
  it('keeps a ready card, records a timeout, and still places the next card', async () => {
    const notes = new Map<string, string>([
      ['one', 'Ready card for the first chapter. Learning objective: use the first item.'],
      ['two', generatingActivityNote('Chapter two')],
      ['three', generatingActivityNote('Chapter three')],
    ]);
    const calls: string[] = [];
    await refreshActivityChaptersInOrder(
      [
        { id: 'one', title: 'Chapter one', hadShowable: true },
        { id: 'two', title: 'Chapter two', hadShowable: false },
        { id: 'three', title: 'Chapter three', hadShowable: false },
      ],
      {
        refresh: async (chapter) => {
          calls.push(chapter.id);
          if (chapter.id === 'one') return { status: 'showable' };
          if (chapter.id === 'two') throw new Error('Activity generation timed out');
          notes.set('three', 'Third card with a worked example and a check.');
          return { status: 'showable' };
        },
        onFailure: async (chapter, note) => {
          notes.set(chapter.id, note);
        },
      },
    );
    expect(calls).toEqual(['one', 'two', 'two', 'three']);
    expect(notes.get('one')).toContain('Ready card');
    expect(notes.get('one')).not.toMatch(/not complete enough/i);
    expect(notes.get('two')).toBe('Activity generation timed out for Chapter two.');
    expect(notes.get('three')).toContain('Third card');
  });

  it('does not overwrite a showable activity when the new one is rejected', async () => {
    const notes = new Map<string, string>([['kept', 'Showable saved activity.']]);
    await refreshActivityChaptersInOrder([{ id: 'kept', title: 'Kept chapter', hadShowable: true }], {
      refresh: async () => ({ status: 'rejected', reason: 'Activity 1 cannot be taught.' }),
      onFailure: async (chapter, note) => {
        notes.set(chapter.id, note);
      },
    });
    expect(notes.get('kept')).toBe('Showable saved activity.');
  });

  it('returns the calendar before the second chapter model call finishes', async () => {
    let releaseSecond: () => void = () => undefined;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let secondFinished = false;
    const calendar = {
      lessons: [
        { chapter: 'Chapter one', notes: 'Ready card for the first chapter.' },
        { chapter: 'Chapter two', notes: generatingActivityNote('Chapter two') },
        { chapter: 'Chapter three', notes: generatingActivityNote('Chapter three') },
      ],
    };
    const notes = new Map(calendar.lessons.map((lesson) => [lesson.chapter, lesson.notes]));
    const { body, refresh } = calendarThenActivityRefresh(calendar, () =>
      refreshActivityChaptersInOrder(
        [
          { id: 'Chapter one', title: 'Chapter one', hadShowable: true },
          { id: 'Chapter two', title: 'Chapter two', hadShowable: false },
          { id: 'Chapter three', title: 'Chapter three', hadShowable: false },
        ],
        {
          refresh: async (chapter) => {
            if (chapter.id === 'Chapter one') return { status: 'showable' };
            if (chapter.id === 'Chapter two') {
              await secondGate;
              secondFinished = true;
              throw new Error('Activity generation timed out');
            }
            notes.set(chapter.title, 'Third card is ready.');
            return { status: 'showable' };
          },
          onFailure: async (chapter, note) => {
            notes.set(chapter.title, note);
          },
        },
      ),
    );
    expect(body.lessons[0].notes).toContain('Ready card');
    expect(secondFinished).toBe(false);
    expect(body.lessons[1].notes).toBe(generatingActivityNote('Chapter two'));
    releaseSecond();
    await refresh;
    expect(secondFinished).toBe(true);
    expect(notes.get('Chapter one')).toContain('Ready card');
    expect(notes.get('Chapter two')).toMatch(/timed out/);
    expect(notes.get('Chapter three')).toContain('Third card');
  });

  it('uses the generating sentence instead of the incomplete sentence while a pack is pending', () => {
    const pending = activityDayNotes({
      chapterTitle: 'Chapter two',
      activities: [],
      generating: true,
    });
    expect(pending.notes).toBe(generatingActivityNote('Chapter two'));
    expect(pending.notes).not.toMatch(/not complete enough/i);
  });
});
