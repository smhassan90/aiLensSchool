import { PlannerAnalysisSource } from '@prisma/client';
import { mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { z } from 'zod';
import { parseModelJson } from '../ai/parse-model-json';
import {
  CHAPTER_ACTIVITY_SYSTEM_PROMPT,
  CHAPTER_TEACHING_PACK_PROMPT_VERSION,
  CHAPTER_TEACHING_PACK_SYSTEM_PROMPT,
} from '../ai/prompts';
import { activityShapeGuidance } from './chapter-activity-shape';
import { buildTeachingPackHeader } from './class-age-hint';
import { isShowableSavedActivity } from '../academic-planner/saved-activity-plan';
import { activitiesRepeatEachOther, collectClassroomFocusIssues } from './activity-focus';
import { assertActivityQuality } from './activity-quality';
import { groundTeachingPack } from './chapter-teaching-pack.ground';
import {
  ChapterTeachingPackOutput,
  ChapterTeachingPackSchema,
  coerceChapterTeachingPack,
  parseChapterTeachingPackJson,
} from './schemas/chapter-teaching-pack.schema';
import { heuristicChapterTeachingPack } from './chapter-teaching-pack.heuristic';
import {
  activityChapterContext,
  parseSectionPlans,
  teachingPackFromSectionPlans,
  type SectionPlan,
} from '../academic-planner/section-teaching-plan';

export type GenerateChapterTeachingPackResult = {
  pack: ChapterTeachingPackOutput;
  sectionPlans?: SectionPlan[];
  source: PlannerAnalysisSource;
  warnings: Array<{ code: string; message: string }>;
  provider: string;
  model: string;
};

const FULL_TEXT_LIMIT = 48_000;

const QUESTIONS_ONLY_PROMPT = `Extract classroom questions from the textbook exercises below. Return ONLY JSON: {"questions":[{"sliceKey":"s1","question":"...","expectedAnswer":"...","format":"WRITTEN"}]}.
Rules:
- 6–20 questions, taken from the exercises (keep the exercise wording; shorten only if very long). Cover every section that has exercises.
- Mix formats: mostly WRITTEN, plus ORAL for speaking tasks. format is ORAL, WRITTEN, or QUICK_FIRE.
- expectedAnswer = the correct answer from the text; for open tasks (essay, debate) list what a good answer must include.
- sliceKey = one of the provided section keys (the section the exercise belongs to). Use null only if it fits no section.
- Do not invent facts. No markdown.`;

export async function generateChapterTeachingPack(input: {
  chapterTitle: string;
  chapterText: string;
  subjectName: string;
  classLabel: string;
  bookTitle: string;
  lessonText?: string;
  exercisesText?: string;
}): Promise<GenerateChapterTeachingPackResult> {
  const warnings: GenerateChapterTeachingPackResult['warnings'] = [];
  const compiled = input.chapterText.trim();
  if (compiled.length < 200) {
    warnings.push({ code: 'CHAPTER_CONTENT_SHORT', message: 'Chapter text is short; using provisional pack.' });
    return {
      pack: heuristicChapterTeachingPack(input),
      source: PlannerAnalysisSource.PROVISIONAL,
      warnings,
      provider: 'heuristic',
      model: 'provisional',
    };
  }

  const header = buildTeachingPackHeader({
    subjectName: input.subjectName,
    classLabel: input.classLabel,
    bookTitle: input.bookTitle,
    chapterTitle: input.chapterTitle,
  });

  const sectionPlans = parseSectionPlans(compiled);
  let lastError: Error | null = null;
  let correction = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (sectionPlans.length >= 2) {
        return await packWithChapterActivities(input.chapterTitle, header, compiled, sectionPlans, correction);
      }
      return await requestCompletePack(input, header, compiled, warnings, correction);
    } catch (error) {
      lastError = error instanceof Error ? error : new Error('Teaching pack generation failed');
      correction = lastError.message;
    }
  }
  throw lastError ?? new Error('Teaching pack generation failed');
}

function packWithChapterActivities(
  chapterTitle: string,
  header: string,
  compiled: string,
  plans: SectionPlan[],
  correction: string,
): Promise<GenerateChapterTeachingPackResult> {
  return requestChapterActivities(chapterTitle, header, compiled, plans, correction);
}

async function requestChapterActivities(
  chapterTitle: string,
  header: string,
  compiled: string,
  plans: SectionPlan[],
  correction: string,
): Promise<GenerateChapterTeachingPackResult> {
  const draft = teachingPackFromSectionPlans(plans, chapterTitle);
  const keys = draft.readingSlices.map((slice) => `${slice.sliceKey}: ${slice.title}`).join('\n');
  const repair = correction
    ? `\n\nThe previous activities were rejected. Rewrite all three. ${correction.slice(0, 900)}`
    : '';
  const { text, provider, model } = await requestModelText(
    CHAPTER_ACTIVITY_SYSTEM_PROMPT,
    `${header}${activityShapeGuidance(compiled)}${repair}\n\nUse only these section keys:\n${keys}\n\n--- CHAPTER ---\n${activityChapterContext(compiled)}\n--- END CHAPTER ---`,
  );
  const raw = parseModelJson(text);
  const returned = Array.isArray(raw) ? raw : (raw as { activities?: unknown }).activities;
  const coerced = coerceChapterTeachingPack({ ...draft, activities: returned }) as {
    activities?: ChapterTeachingPackOutput['activities'];
  };
  const validKeys = new Set(draft.readingSlices.map((slice) => slice.sliceKey));
  const fallbackKey = draft.readingSlices[0]?.sliceKey ?? 's1';
  const activities = (coerced.activities ?? []).map((activity) => ({
    ...activity,
    sliceKey: activity.sliceKey && validKeys.has(activity.sliceKey) ? activity.sliceKey : fallbackKey,
  }));
  const pack = ChapterTeachingPackSchema.parse({ ...draft, activities });
  const grounded = groundTeachingPack(pack, compiled);
  assertActivityQuality(grounded.activities, compiled);
  assertConductableActivities(grounded.activities, compiled);
  return {
    pack: grounded,
    sectionPlans: plans,
    source: PlannerAnalysisSource.MANUAL,
    warnings: [],
    provider,
    model,
  };
}

export function assertConductableActivities(
  activities: ChapterTeachingPackOutput['activities'],
  chapterText: string,
): void {
  const first = activities[0];
  if (!first) throw new Error('No classroom activity was returned');
  const material = `${first.description}\n${first.steps.join('\n')}`;
  if (/introduction and instructions|each student produces an individual result|check each book or voice/i.test(material)) {
    throw new Error('Activity 1 still uses a fixed activity template');
  }
  const titles = activities.map((activity) => activity.title.trim().toLowerCase());
  if (new Set(titles).size < titles.length) throw new Error('The activities repeat one title');
  if (activities.some((activity) => /\b(recap|whip[- ]around)\b/i.test(activity.title))) {
    throw new Error('Recap and whip-around activities are not valid');
  }
  const showable = isShowableSavedActivity(
    {
      sliceKey: first.sliceKey ?? null,
      title: first.title,
      description: first.description,
      participationTechnique: first.participationTechnique,
      materials: first.materials,
      learningObjective: first.learningObjective,
      teacherSteps: first.steps,
      expectedOutcome: first.expectedOutcome,
      durationMinutes: first.durationMinutes,
    },
    chapterText,
  );
  if (!showable || first.durationMinutes !== 40) {
    throw new Error(
      'Activity 1 cannot be taught. It needs a distinct objective, 3 to 5 teacher steps, an example, a 40-minute duration, and a complete numbered item when this unit is a skill.',
    );
  }
  const firstIssues = collectClassroomFocusIssues(first, chapterText);
  const restIssues = activities.slice(1).flatMap((activity) => collectClassroomFocusIssues(activity, chapterText));
  const focus = [
    ...(firstIssues.length ? [`Activity 1 cannot be taught. ${firstIssues.slice(0, 6).join('; ')}`] : []),
    ...restIssues,
  ];
  const repeated = activitiesRepeatEachOther(activities);
  if (repeated) focus.push(repeated);
  if (focus.length) throw new Error(focus.slice(0, 8).join('; '));
}

function acceptPack(
  pack: GenerateChapterTeachingPackResult['pack'],
  compiled: string,
  warnings: GenerateChapterTeachingPackResult['warnings'],
  provider: string,
  model: string,
  correction: string,
): GenerateChapterTeachingPackResult {
  const grounded = groundTeachingPack(pack, compiled);
  try {
    assertActivityQuality(grounded.activities, compiled);
    assertConductableActivities(grounded.activities, compiled);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Activity quality failed';
    throw new Error(correction ? `${message}. Previous attempt: ${correction.slice(0, 400)}` : message);
  }
  return { pack: grounded, source: PlannerAnalysisSource.AI, warnings, provider, model };
}

async function requestCompletePack(
  input: {
    chapterTitle: string;
    lessonText?: string;
    exercisesText?: string;
  },
  header: string,
  compiled: string,
  warnings: GenerateChapterTeachingPackResult['warnings'],
  correction: string,
): Promise<GenerateChapterTeachingPackResult> {
  const repair = correction
    ? `\n\nThe previous activities were rejected. Rewrite only the activities so they pass this check: ${correction.slice(0, 1200)}\nKeep the activities specific to different sections. Do not use a generic unit recap.`
    : '';
  try {
    if (compiled.length <= FULL_TEXT_LIMIT) {
      const { pack, provider, model } = await requestTeachingPack(
        CHAPTER_TEACHING_PACK_SYSTEM_PROMPT,
        `${header}${activityShapeGuidance(compiled)}${repair}\n\n--- CHAPTER TEXT ---\n${compiled}\n--- END CHAPTER TEXT ---`,
      );
      return acceptPack(pack, compiled, warnings, provider, model, correction);
    }

    const exercises = (input.exercisesText ?? '').trim();
    warnings.push({
      code: 'LESSON_TEXT_TRUNCATED',
      message: 'The unit was longer than 48,000 characters, so each section was sent with its story and exercises instead of only the opening pages.',
    });
    const first = await requestTeachingPack(
      CHAPTER_TEACHING_PACK_SYSTEM_PROMPT,
      `${header}${activityShapeGuidance(compiled)}${repair}\n\nThe unit is long. Every section below is included. Design the activities from what is specific in this unit, and include the material the teacher needs.\n\n${activityChapterContext(compiled)}`,
    );

    let questions = first.pack.questions;
    if (exercises) {
      let exerciseBody = exercises;
      if (exerciseBody.length > FULL_TEXT_LIMIT) {
        exerciseBody = exerciseBody.slice(0, FULL_TEXT_LIMIT);
        warnings.push({
          code: 'EXERCISES_TEXT_TRUNCATED',
          message: 'Exercises text exceeded 48,000 characters; only the first 48,000 were sent.',
        });
      }
      const sliceList = first.pack.readingSlices.map((slice) => `${slice.sliceKey}: ${slice.title}`).join('\n');
      try {
        const extracted = await requestQuestionList(
          `${header}\n\nSections:\n${sliceList}\n\n--- EXERCISES ---\n${exerciseBody}\n--- END EXERCISES ---`,
        );
        if (extracted.length) questions = extracted.slice(0, 40);
      } catch (error) {
        warnings.push({
          code: 'EXERCISE_QUESTIONS_FAILED',
          message: error instanceof Error ? error.message : 'Exercise question pass failed',
        });
      }
    }

    const pack = ChapterTeachingPackSchema.parse(
      coerceChapterTeachingPack({ ...first.pack, questions: questions.slice(0, 40) }),
    );
    return acceptPack(pack, compiled, warnings, first.provider, first.model, correction);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Teaching pack generation failed';
    throw new Error(message);
  }
}

export { CHAPTER_TEACHING_PACK_PROMPT_VERSION };

async function requestTeachingPack(system: string, user: string): Promise<{
  pack: ChapterTeachingPackOutput;
  provider: string;
  model: string;
}> {
  const { text, provider, model } = await requestModelText(system, user);
  return { pack: parseChapterTeachingPackJson(text), provider, model };
}

const ExtractedQuestionsSchema = z.object({
  questions: z
    .array(
      z.object({
        sliceKey: z.string().regex(/^s\d{1,2}$/).nullable().optional(),
        question: z.string().min(5).max(600),
        expectedAnswer: z.string().min(2).max(1200),
        format: z.enum(['ORAL', 'WRITTEN', 'QUICK_FIRE']),
      }),
    )
    .min(1)
    .max(40),
});

async function requestQuestionList(user: string): Promise<ChapterTeachingPackOutput['questions']> {
  const { text } = await requestModelText(QUESTIONS_ONLY_PROMPT, user);
  const raw = parseModelJson(text) as { questions?: unknown } | unknown;
  const questions = Array.isArray(raw) ? raw : (raw as { questions?: unknown })?.questions;
  const validated = ExtractedQuestionsSchema.parse(
    coerceChapterTeachingPack({
      complexity: 'MEDIUM',
      summary: 'Questions extracted from the unit exercises for validation only.',
      teacherGuide: ['Check each exercise answer against the textbook.'],
      readingSlices: [
        {
          sliceKey: 's1',
          title: 'Exercises',
          readingFrom: 'From the exercises',
          explainPoints: ['Use the textbook answers.'],
        },
      ],
      questions,
      activities: [],
      revisionPoints: [{ point: 'Review each section of the unit.' }],
    }),
  );
  return validated.questions;
}

async function requestModelText(
  system: string,
  user: string,
): Promise<{ text: string; provider: string; model: string }> {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  const model = process.env.OPENAI_MODEL?.trim() || 'gpt-4o-mini';
  const cursorKey = process.env.CURSOR_API_KEY?.trim();
  const errors: string[] = [];

  if (!apiKey && !cursorKey) {
    throw new Error('No OPENAI_API_KEY or CURSOR_API_KEY');
  }

  if (apiKey) {
    try {
      const response = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(
          Number(process.env.CHAPTER_TEACHING_PACK_OPENAI_TIMEOUT_MS ?? '180000') || 180_000,
        ),
        body: JSON.stringify({
          model,
          temperature: 0.2,
          response_format: { type: 'json_object' },
          max_tokens: 8192,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        }),
      });
      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`OpenAI ${response.status}: ${errText.slice(0, 400)}`);
      }
      const json = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        model?: string;
      };
      const text = json.choices?.[0]?.message?.content ?? '';
      if (!text.trim()) throw new Error('OpenAI returned empty teaching pack JSON');
      return { text, provider: 'openai', model: json.model ?? model };
    } catch (error) {
      errors.push(error instanceof Error ? error.message : 'OpenAI generation failed');
    }
  }

  if (cursorKey) {
    try {
      const cursor = await generateTeachingPackViaCursor(system, user);
      return { text: cursor.text, provider: 'cursor', model: cursor.model };
    } catch (error) {
      errors.push(error instanceof Error ? error.message : 'Cursor generation failed');
    }
  }

  throw new Error(errors.join(' | ') || 'Teaching pack generation failed');
}

async function generateTeachingPackViaCursor(
  system: string,
  user: string,
): Promise<{ text: string; model: string }> {
  const apiKey = process.env.CURSOR_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('CURSOR_API_KEY not set');
  }
  const model =
    process.env.CURSOR_JSON_MODEL?.trim() ||
    process.env.CURSOR_MODEL?.trim() ||
    'composer-2.5';
  const { Agent, JsonlLocalAgentStore } = await import('@cursor/sdk');
  const id = `chapter-pack-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const cwd = join(tmpdir(), 'ailens-cursor-cwd', id);
  const storeDir = join(tmpdir(), 'ailens-cursor-store', id);
  mkdirSync(cwd, { recursive: true });
  mkdirSync(storeDir, { recursive: true });

  const timeoutMs =
    Number(process.env.CHAPTER_TEACHING_PACK_CURSOR_TIMEOUT_MS ?? '300000') || 300_000;
  const prompt = `${system}\n\n${user}\n\nReturn ONLY valid JSON. Do not edit files or run tools.`;
  const result = (await Promise.race([
    Agent.prompt(prompt, {
      apiKey,
      model: { id: model },
      local: {
        cwd,
        store: new JsonlLocalAgentStore(storeDir),
      },
    }),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Cursor teaching pack generation timed out')), timeoutMs),
    ),
  ])) as { status: string; result?: string; model?: { id?: string } };

  if (result.status !== 'finished') {
    throw new Error(`Cursor agent ${result.status || 'failed'} before returning pack JSON`);
  }
  const text = typeof result.result === 'string' ? result.result : '';
  if (!text.trim()) {
    throw new Error('Cursor agent returned empty teaching pack JSON');
  }
  return { text, model: result.model?.id ?? model };
}
