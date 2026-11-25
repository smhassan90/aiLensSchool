"use client";

import { SchoolLetterhead } from "@/components/brand/school-letterhead";
import { fixDisplayText } from "@/lib/fix-display-text";
import { plannerDaySummary, plannerDayWord } from "@/lib/planner-day-kind";
import type { PlannerLesson } from "@/lib/planner-view-model";
import type { PlannerVersionPayload } from "@/services/academic-planner.service";
import { formatStatusLabel } from "@/lib/display-labels";

type PlannerPrintSheetProps = {
  payload: PlannerVersionPayload;
  schoolName?: string | null;
  schoolLogo?: string | null;
};

function formalDate(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
}

function chapterTitle(payload: PlannerVersionPayload, chapterKey: string | null): string | null {
  if (!chapterKey) return null;
  const chapter = payload.chapters.find((item) => String(item.chapterKey) === chapterKey);
  const title = chapter?.title;
  return typeof title === "string" && title.trim() ? title.trim() : null;
}

function periodLabel(lesson: PlannerLesson): string {
  const period = lesson.periodNumber != null ? `Period ${lesson.periodNumber}` : "";
  const time =
    lesson.startTime && lesson.endTime ? `${lesson.startTime}–${lesson.endTime}` : "";
  return [period, time].filter(Boolean).join(" · ") || "—";
}

function classWork(lesson: PlannerLesson, chapter: string | null): { heading: string; body: string } {
  const word = plannerDayWord(lesson);
  const summary = plannerDaySummary(lesson, chapter);
  const notes = lesson.teacherNotes?.trim() ?? "";
  const objectives = lesson.objectives.map((line) => line.trim()).filter(Boolean);
  const objectiveBlock = objectives
    .filter((line) => !notes.includes(line))
    .map((line) => `Objective: ${line}`)
    .join("\n");
  const body = [summary, objectiveBlock, notes]
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n\n");
  return { heading: word, body };
}

export function PlannerPrintSheet({ payload, schoolName, schoolLogo }: PlannerPrintSheetProps) {
  const { planner } = payload;
  const lessons = [...payload.lessons].sort((a, b) => {
    const dayA = a.dayNumber ?? a.sequence;
    const dayB = b.dayNumber ?? b.sequence;
    return dayA - dayB;
  });
  const book = planner.libraryBook?.title?.trim();

  return (
    <article className="planner-print mx-auto max-w-4xl bg-white font-serif text-black">
      <div className="border-4 border-double border-black p-1">
        <div className="border border-black px-6 py-6">
          <SchoolLetterhead
            name={(schoolName?.trim() || "School").toUpperCase()}
            logo={schoolLogo}
            titleClassName="font-serif text-2xl tracking-[0.14em]"
            logoClassName="h-16 w-16 rounded-none border-2 border-black"
          />
          <p className="mt-3 text-center font-serif text-[11px] tracking-[0.35em]">ACADEMIC PLANNER</p>
          <h1 className="mt-2 text-center font-serif text-lg font-bold uppercase tracking-wide">
            {fixDisplayText(planner.title || `${planner.classLabel} — ${planner.subject.name}`)}
          </h1>

          <table className="mt-5 w-full border-collapse text-sm">
            <tbody>
              <tr>
                <th className="w-28 border border-black px-2 py-1.5 text-left font-semibold">Class</th>
                <td className="border border-black px-2 py-1.5">{fixDisplayText(planner.classLabel) || "—"}</td>
                <th className="w-28 border border-black px-2 py-1.5 text-left font-semibold">Subject</th>
                <td className="border border-black px-2 py-1.5">{fixDisplayText(planner.subject.name)}</td>
              </tr>
              <tr>
                <th className="border border-black px-2 py-1.5 text-left font-semibold">Teacher</th>
                <td className="border border-black px-2 py-1.5">{fixDisplayText(planner.teacher.name)}</td>
                <th className="border border-black px-2 py-1.5 text-left font-semibold">Exam</th>
                <td className="border border-black px-2 py-1.5">
                  {formatStatusLabel(planner.examType)} · {formalDate(planner.examDate)}
                </td>
              </tr>
              <tr>
                <th className="border border-black px-2 py-1.5 text-left font-semibold">From</th>
                <td className="border border-black px-2 py-1.5">{formalDate(planner.startDate)}</td>
                <th className="border border-black px-2 py-1.5 text-left font-semibold">Teaching days</th>
                <td className="border border-black px-2 py-1.5">{lessons.length}</td>
              </tr>
              {book ? (
                <tr>
                  <th className="border border-black px-2 py-1.5 text-left font-semibold">Textbook</th>
                  <td className="border border-black px-2 py-1.5" colSpan={3}>
                    {fixDisplayText(book)}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>

          {lessons.length === 0 ? (
            <p className="mt-6 text-center text-sm">This planner has no teaching days yet.</p>
          ) : (
            <table className="mt-6 w-full border-collapse text-[12px] leading-snug">
              <thead>
                <tr className="bg-neutral-100">
                  <th className="w-12 border border-black px-1.5 py-1.5 text-left font-semibold">Day</th>
                  <th className="w-[7.5rem] border border-black px-1.5 py-1.5 text-left font-semibold">Date</th>
                  <th className="w-[6.5rem] border border-black px-1.5 py-1.5 text-left font-semibold">Period</th>
                  <th className="w-[8.5rem] border border-black px-1.5 py-1.5 text-left font-semibold">Chapter</th>
                  <th className="border border-black px-1.5 py-1.5 text-left font-semibold">Class work</th>
                </tr>
              </thead>
              <tbody>
                {lessons.map((lesson, index) => {
                  const chapter = chapterTitle(payload, lesson.chapterKey);
                  const work = classWork(lesson, chapter);
                  const day = lesson.dayNumber ?? index + 1;
                  return (
                    <tr key={lesson.lessonKey}>
                      <td className="border border-black px-1.5 py-1.5 align-top font-semibold">{day}</td>
                      <td className="border border-black px-1.5 py-1.5 align-top">{formalDate(lesson.date)}</td>
                      <td className="border border-black px-1.5 py-1.5 align-top">
                        {periodLabel(lesson)}
                        <span className="mt-0.5 block text-[11px]">{lesson.plannedMinutes} min</span>
                      </td>
                      <td className="border border-black px-1.5 py-1.5 align-top">
                        {chapter ? fixDisplayText(chapter) : "—"}
                      </td>
                      <td className="border border-black px-1.5 py-1.5 align-top">
                        <p className="font-semibold uppercase tracking-wide">{work.heading}</p>
                        {work.body ? (
                          <p className="mt-1 whitespace-pre-line">{fixDisplayText(work.body)}</p>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}

          <div className="mt-10 grid grid-cols-2 gap-10 text-sm">
            <p>
              Teacher
              <span className="mt-8 block border-t border-black pt-1">{fixDisplayText(planner.teacher.name)}</span>
            </p>
            <p>
              Principal
              <span className="mt-8 block border-t border-black pt-1">Signature and date</span>
            </p>
          </div>
        </div>
      </div>
    </article>
  );
}
