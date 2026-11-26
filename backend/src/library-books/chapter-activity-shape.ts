import { chapterIsSkillUnit } from './activity-focus';

export type ChapterActivityShape = 'skill' | 'two-voices' | 'cast' | 'regions' | 'case';

function hits(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

/**
 * How the class should be arranged, read from the unit itself.
 * People, regions, and a real calculation are different jobs.
 */
export function chapterActivityShape(chapterText?: string): ChapterActivityShape {
  const text = chapterText ?? '';
  if (!text.trim()) return 'case';
  if (chapterIsSkillUnit(text)) return 'skill';

  const births = hits(text, /\b(was born|died on|was martyred|martyred on)\b/gi);
  const movements = hits(text, /\bmovement of\b/gi);
  const statements = hits(text, /\bstatements of\b/gi);
  const regions = hits(
    text,
    /\b(climates?|deserts?|plateaus?|mountains?|coasts?|coastal|rainfalls?|monsoons?|latitudes?|longitudes?|plains?)\b/gi,
  );

  if (births >= 3 || movements >= 3) return 'cast';
  if (statements >= 2 && births < 3) return 'two-voices';
  if (regions >= 6) return 'regions';
  return 'case';
}

/** Instruction appended to the model request. It names the shape, never a chapter. */
export function activityShapeGuidance(chapterText?: string): string {
  const shape = chapterActivityShape(chapterText);
  const lead: Record<ChapterActivityShape, string> = {
    skill:
      'This unit is a skill or procedure. Follow shape 1. Do not turn it into teams or region groups.',
    'two-voices':
      'This unit compares two people. Follow shape 2. Use the two people in the unit. Students stay seated.',
    cast:
      'This unit presents several people with their own actions. Follow shape 3. One seated group for each person who has their own actions. Students stay seated.',
    regions:
      'This unit is organised as regions or climate. Follow shape 4. One seated group for each region or zone named in the unit. Book points are required. One extra point is allowed only when the student says it is not from the book.',
    case:
      'This unit is not a calculation, a pair of speakers, a cast of people, or a set of regions. Follow shape 5 when it lists parallel items. Otherwise follow shape 6.',
  };
  return `\n\nUNIT SHAPE\n${lead[shape]}\n`;
}
