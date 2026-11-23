import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  PlannerAnalysisSource,
  PlannerContentStatus,
  PlannerExamRisk,
  PlannerStatus,
  PlannerLessonKind,
  PlannerVersionOrigin,
  PlannerVersionStatus,
  Prisma,
  TeacherStatus,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../database/prisma.service';
import { TenantService } from '../common/services/tenant.service';
import { AuthUser } from '../common/types/auth-user.type';
import { LibraryBooksService } from '../library-books/library-books.service';
import { PlannerChapterAnalysisService } from '../ai/services/planner-chapter-analysis.service';
import { TimetableResolverService } from '../timetables/timetable-resolver.service';
import { teacherDisplayName } from '../common/utils/person-name';
import { gradeClassLabel, sectionClassLabel } from '../common/utils/section-class-label';
import { joinCompiledChapter } from '../ai/schemas/chapter-compile.schema';
import { packNeedsRefresh, teacherGuideBullets } from './section-teaching-plan';
import { plannerChapterContentHash, plannerChapterContentStatus } from './planner-content.util';
import { fixLibraryTextEncoding } from '../library-books/fix-library-text-encoding';
import { AcademicPlannersService } from './academic-planners.service';
import { PlannerContentService } from './planner-content.service';
import { buildPlannerTeachingSlots } from './academic-planners-schedule.helper';
import { generateSchedule, ChapterForSegments } from './schedule-engine';
import { PlannerSettings, PlannerVersionPayload, ScheduleLessonDraft } from './planner-types';
import { DEFAULT_SCHOOL_TIMEZONE } from '../teachers/teacher-checkin';
import { PlannerAccessService } from './planner-access.service';
import {
  applyDefaultTimetableFallback,
  isTimetableRequiredError,
  subjectHasPublishedTimetableSlots,
} from './planner-timetable-fallback.util';
import {
  analysisFromTeachingPack,
  loadTeachingPacksByChapterIds,
} from '../library-books/chapter-teaching-pack-analysis.loader';
import { CHAPTER_TEACHING_PACK_PROMPT_VERSION } from '../ai/prompts';
import { refreshChapterTeachingPack } from '../library-books/chapter-teaching-pack.refresh';
import {
  activityDayNotes,
  chooseShowableChapterActivity,
  explainShowableSavedActivityFailures,
  isShowableSavedActivity,
  type SavedActivity,
} from './saved-activity-plan';
import {
  calendarThenActivityRefresh,
  refreshActivityChaptersInOrder,
  type ActivityRefreshChapter,
} from './activity-refresh-queue';
import { assignActivityFormatIndexes } from './classroom-activity-styles';
import { generateDayPlanFromTeachingPacks, rebuildLessonFromPack } from './day-plan-from-teaching-pack';
import { moveLesson as moveLessonOnSlots } from './schedule-engine';
import { PlannerChapterAnalysis } from '../ai/schemas/planner-chapter-analysis.schema';

@Injectable()
export class AcademicPlannersWorkflowService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenant: TenantService,
    private readonly libraryBooks: LibraryBooksService,
    private readonly content: PlannerContentService,
    private readonly analysis: PlannerChapterAnalysisService,
    private readonly resolver: TimetableResolverService,
    private readonly planners: AcademicPlannersService,
    private readonly access: PlannerAccessService,
  ) {}

  private readonly generateInflight = new Map<string, Promise<Partial<PlannerVersionPayload>>>();
  private readonly activityRefreshInflight = new Set<string>();

  async list(
    user: AuthUser,
    query: { status?: string; sectionId?: string; subjectId?: string; teacherId?: string; scope?: string },
  ) {
    const actor = await this.access.resolveActor(user);
    const schoolId = actor.schoolId;
    const scope = query.scope ?? 'mine';
    const where: Prisma.AcademicPlannerWhereInput = {
      schoolId,
      archivedAt: null,
      status: { not: PlannerStatus.ARCHIVED },
      ...(query.status ? { status: query.status as PlannerStatus } : {}),
      ...(query.sectionId ? { sectionId: query.sectionId } : {}),
      ...(query.subjectId ? { subjectId: query.subjectId } : {}),
      ...(query.teacherId ? { teacherId: query.teacherId } : {}),
    };

    const schoolWide = scope === 'school' && actor.isPrincipalOrAdmin;
    if (!schoolWide) {
      const or: Prisma.AcademicPlannerWhereInput[] = [{ createdById: actor.userId }];
      if (actor.teacherProfileId) {
        or.push({ teacherId: actor.teacherProfileId });
      }
      if (!actor.isPrincipalOrAdmin && !actor.teacherProfileId) {
        return [];
      }
      where.OR = or;
    }

    const rows = await this.prisma.academicPlanner.findMany({
      where,
      include: {
        subject: { select: { name: true } },
        section: { select: { name: true, grade: { select: { name: true } } } },
        teacher: { select: { user: { select: { firstName: true, lastName: true } }, gender: true } },
        workingVersion: { select: { id: true, status: true } },
      },
      orderBy: { updatedAt: 'desc' },
      take: 100,
    });
    return rows.map((p) => ({
      id: p.id,
      title: p.title,
      status: p.status,
      classLabel: gradeClassLabel(p.section),
      subjectName: p.subject.name,
      teacherName: teacherDisplayName(p.teacher.user.firstName, p.teacher.user.lastName, p.teacher.gender),
      examDate: p.examDate.toISOString().slice(0, 10),
      sectionId: p.sectionId,
      subjectId: p.subjectId,
      workingVersionId: p.workingVersionId,
      workingVersionStatus: p.workingVersion?.status ?? null,
    }));
  }

  async getOptions(user: AuthUser, sectionId: string, subjectId: string) {
    const schoolId = this.tenant.requireSchoolId(user);
    const actor = await this.access.resolveActor(user);
    const section = await this.prisma.section.findFirst({
      where: { id: sectionId, schoolId },
      include: { grade: true },
    });
    if (!section) {
      throw new NotFoundException({ code: 'SECTION_NOT_FOUND', message: 'Section not found' });
    }
    const subject = await this.prisma.subject.findFirst({
      where: { id: subjectId, schoolId },
      select: { id: true, name: true, libraryBookId: true },
    });
    if (!subject) {
      throw new NotFoundException({ code: 'SUBJECT_NOT_FOUND', message: 'Subject not found' });
    }

    const year = await this.prisma.academicYear.findFirst({
      where: { schoolId, isCurrent: true },
      orderBy: { startDate: 'desc' },
    });

    const classSubject = year
      ? await this.prisma.classSubject.findFirst({
          where: { sectionId, subjectId, academicYearId: year.id },
          include: {
            teacher: { select: { id: true, gender: true, user: { select: { firstName: true, lastName: true } } } },
            assistantTeacher: {
              select: { id: true, gender: true, user: { select: { firstName: true, lastName: true } } },
            },
          },
        })
      : null;

    const teachers = await this.prisma.teacherProfile.findMany({
      where: { schoolId, status: TeacherStatus.ACTIVE },
      select: { id: true, gender: true, user: { select: { firstName: true, lastName: true } } },
      take: 200,
    });

    const eligibleTeachers = teachers
      .filter((t) => classSubject?.teacherId === t.id || classSubject?.assistantTeacherId === t.id)
      .map((t) => ({
        id: t.id,
        name: teacherDisplayName(t.user.firstName, t.user.lastName, t.gender),
      }));
    if (classSubject?.teacher && !eligibleTeachers.some((e) => e.id === classSubject.teacher!.id)) {
      eligibleTeachers.unshift({
        id: classSubject.teacher.id,
        name: teacherDisplayName(
          classSubject.teacher.user.firstName,
          classSubject.teacher.user.lastName,
          classSubject.teacher.gender,
        ),
      });
    }
    if (section.classTeacherId) {
      const classTeacher = teachers.find((t) => t.id === section.classTeacherId);
      if (classTeacher && !eligibleTeachers.some((e) => e.id === classTeacher.id)) {
        eligibleTeachers.push({
          id: classTeacher.id,
          name: teacherDisplayName(
            classTeacher.user.firstName,
            classTeacher.user.lastName,
            classTeacher.gender,
          ),
        });
      }
    }

    const isSubjectTeacher =
      actor.teacherProfileId != null &&
      classSubject != null &&
      (classSubject.teacherId === actor.teacherProfileId ||
        classSubject.assistantTeacherId === actor.teacherProfileId);
    let recommendedPlannerTeacherId: string | null = null;
    if (isSubjectTeacher && actor.teacherProfileId) {
      recommendedPlannerTeacherId = actor.teacherProfileId;
    } else if (actor.teacherProfileId && section.classTeacherId === actor.teacherProfileId) {
      recommendedPlannerTeacherId = actor.teacherProfileId;
    } else if (actor.headSectionIds.includes(sectionId) && classSubject?.teacherId) {
      recommendedPlannerTeacherId = classSubject.teacherId;
    } else if (eligibleTeachers.length === 1) {
      recommendedPlannerTeacherId = eligibleTeachers[0].id;
    }

    const books = await this.libraryBooks.listGrantedBooksForSchool(schoolId);
    const classLabel = gradeClassLabel(section);
    const subjectLower = subject.name.toLowerCase();
    const scoredBooks = books.map((book) => {
      const subjectMatch = book.subjectLabel.toLowerCase().includes(subjectLower);
      const classMatch =
        book.classLabel.toLowerCase().includes(classLabel.toLowerCase()) ||
        classLabel.toLowerCase().includes(book.classLabel.toLowerCase());
      const score = subjectMatch ? 2 : classMatch ? 1 : 0;
      return { book, score };
    });
    const bestScore = scoredBooks.reduce((max, row) => Math.max(max, row.score), 0);
    const assignedBookId = subject.libraryBookId;
    const grantedBooks = scoredBooks.map(({ book, score }) => {
      const schoolPick = assignedBookId != null && book.id === assignedBookId;
      const heuristicPick =
        assignedBookId == null && score > 0 && score === bestScore;
      return {
        ...book,
        suggested: schoolPick || heuristicPick,
      };
    });

    const examConfigs = year
      ? await this.prisma.examConfig.findMany({
          where: { schoolId, academicYearId: year.id },
          select: { id: true, name: true, startDate: true },
          orderBy: { sequence: 'asc' },
        })
      : [];

    let timetable: {
      source: string;
      periodsPerWeek: number | null;
      typicalMinutes: number | null;
    } | null = null;
    if (year) {
      const grid = await this.resolver.weeklyGridSlots(
        schoolId,
        sectionId,
        year.id,
        year.startDate.toISOString().slice(0, 10),
      );
      const subjectSlots = grid.slots.filter((s) => s.subjectId === subjectId);
      const minutes = subjectSlots
        .map((s) => {
          if (!s.startTime || !s.endTime) return 40;
          const [sh, sm] = s.startTime.split(':').map(Number);
          const [eh, em] = s.endTime.split(':').map(Number);
          return eh * 60 + em - (sh * 60 + sm);
        })
        .filter((m) => m > 0);
      timetable = {
        source: grid.source,
        periodsPerWeek: subjectSlots.length || null,
        typicalMinutes: minutes.length ? Math.round(minutes.reduce((a, b) => a + b, 0) / minutes.length) : null,
      };
    }

    const overlappingPlanners = year
      ? await this.prisma.academicPlanner.findMany({
          where: {
            schoolId,
            sectionId,
            subjectId,
            academicYearId: year.id,
            status: { not: 'ARCHIVED' },
          },
          select: { id: true, title: true, startDate: true, examDate: true, status: true },
        })
      : [];

    return {
      section: { id: section.id, label: sectionClassLabel(section), gradeHasPeriodTimetable: section.grade.hasPeriodTimetable },
      subject: { id: subject.id, name: subject.name },
      eligibleTeachers,
      actorTeacherId: actor.teacherProfileId,
      recommendedPlannerTeacherId,
      grantedBooks,
      examConfigs: examConfigs.map((e) => ({
        id: e.id,
        name: e.name,
        startDate: e.startDate?.toISOString().slice(0, 10) ?? null,
      })),
      timetable,
      overlappingPlanners,
    };
  }

  async listBookChapters(user: AuthUser, bookId: string) {
    const schoolId = this.tenant.requireSchoolId(user);
    const grant = await this.prisma.libraryBookGrant.findFirst({
      where: { schoolId, bookId, canRead: true },
    });
    if (!grant) {
      throw new NotFoundException({ code: 'BOOK_NOT_ASSIGNED', message: 'Book is not assigned to this school' });
    }
    const chapters = await this.prisma.libraryBookChapter.findMany({
      where: { bookId },
      orderBy: [{ chapterNumber: 'asc' }, { title: 'asc' }],
      select: { id: true, chapterNumber: true, title: true, publishedText: true, exercisesText: true },
    });
    return chapters.map((c) => {
      const text = joinCompiledChapter(c.publishedText, c.exercisesText).trim();
      const wordCount = text.split(/\s+/).filter(Boolean).length;
      return {
        id: c.id,
        chapterNumber: c.chapterNumber,
        title: c.title,
        hasContent: text.length >= 200,
        wordCount,
      };
    });
  }

  /** DEV: inspect library teaching pack columns without loading full chapter OCR text. */
  async getChapterTeachingPackDebug(user: AuthUser, bookId: string, libraryChapterId: string) {
    const schoolId = this.tenant.requireSchoolId(user);
    const grant = await this.prisma.libraryBookGrant.findFirst({
      where: { schoolId, bookId, canRead: true },
    });
    if (!grant) {
      throw new NotFoundException({ code: 'BOOK_NOT_ASSIGNED', message: 'Book is not assigned to this school' });
    }
    const chapter = await this.prisma.libraryBookChapter.findFirst({
      where: { id: libraryChapterId, bookId },
      select: {
        id: true,
        chapterNumber: true,
        title: true,
        publishedText: true,
        exercisesText: true,
      },
    });
    if (!chapter) {
      throw new NotFoundException({ code: 'CHAPTER_NOT_FOUND', message: 'Chapter not found in this book' });
    }

    const contentHash = plannerChapterContentHash(chapter.publishedText, chapter.exercisesText);
    const contentStatus = plannerChapterContentStatus(chapter.publishedText, chapter.exercisesText);
    const compiled = joinCompiledChapter(chapter.publishedText, chapter.exercisesText).trim();

    const packRow = await this.prisma.libraryChapterTeachingPack.findUnique({
      where: { libraryBookChapterId: libraryChapterId },
      include: {
        readingSlices: { orderBy: { sortOrder: 'asc' } },
        questions: { orderBy: { sortOrder: 'asc' } },
        activities: { orderBy: { sortOrder: 'asc' } },
        revisionPoints: { orderBy: { sortOrder: 'asc' } },
      },
    });

    const activityAudit = packRow
      ? packRow.activities.map((a) => {
          const saved: SavedActivity = {
            sliceKey: a.sliceKey,
            title: fixLibraryTextEncoding(a.title),
            description: fixLibraryTextEncoding(a.description),
            participationTechnique: fixLibraryTextEncoding(a.participationTechnique),
            materials: a.materials ? fixLibraryTextEncoding(a.materials) : null,
            learningObjective: a.learningObjective
              ? fixLibraryTextEncoding(a.learningObjective)
              : null,
            teacherSteps: a.teacherSteps,
            expectedOutcome: a.expectedOutcome ? fixLibraryTextEncoding(a.expectedOutcome) : null,
            durationMinutes: a.durationMinutes,
          };
          return {
            sortOrder: a.sortOrder,
            sliceKey: a.sliceKey,
            title: saved.title,
            showable: isShowableSavedActivity(saved, compiled),
            failures: explainShowableSavedActivityFailures(saved, compiled),
          };
        })
      : [];

    return {
      chapter: {
        id: chapter.id,
        title: fixLibraryTextEncoding(chapter.title),
        chapterNumber: chapter.chapterNumber,
        contentHash,
        contentStatus,
        compiledCharCount: compiled.length,
        compiledWordCount: compiled.split(/\s+/).filter(Boolean).length,
      },
      codePromptVersion: CHAPTER_TEACHING_PACK_PROMPT_VERSION,
      activityShowableAudit: activityAudit,
      pack: packRow
        ? {
            id: packRow.id,
            contentHash: packRow.contentHash,
            hashMatchesChapter: packRow.contentHash === contentHash,
            complexity: packRow.complexity,
            summary: fixLibraryTextEncoding(packRow.summary),
            teacherGuide: teachingPackStringArray(packRow.teacherGuide),
            source: packRow.source,
            promptVersion: packRow.promptVersion,
            warnings: packRow.warnings,
            generatedAt: packRow.generatedAt.toISOString(),
            readingSlices: packRow.readingSlices.map((s) => ({
              sortOrder: s.sortOrder,
              sliceKey: s.sliceKey,
              title: fixLibraryTextEncoding(s.title),
              readingFrom: fixLibraryTextEncoding(s.readingFrom),
              readingTo: s.readingTo ? fixLibraryTextEncoding(s.readingTo) : null,
              explainPoints: teachingPackStringArray(s.explainPoints),
            })),
            questions: packRow.questions.map((q) => ({
              sortOrder: q.sortOrder,
              sliceKey: q.sliceKey,
              question: fixLibraryTextEncoding(q.question),
              expectedAnswer: fixLibraryTextEncoding(q.expectedAnswer),
              format: q.format,
            })),
            activities: packRow.activities.map((a) => ({
              sortOrder: a.sortOrder,
              sliceKey: a.sliceKey,
              title: fixLibraryTextEncoding(a.title),
              description: fixLibraryTextEncoding(a.description),
              participationTechnique: fixLibraryTextEncoding(a.participationTechnique),
              materials: a.materials ? fixLibraryTextEncoding(a.materials) : null,
              learningObjective: a.learningObjective
                ? fixLibraryTextEncoding(a.learningObjective)
                : null,
              teacherSteps: Array.isArray(a.teacherSteps)
                ? a.teacherSteps.filter((step): step is string => typeof step === 'string')
                : [],
              expectedOutcome: a.expectedOutcome ? fixLibraryTextEncoding(a.expectedOutcome) : null,
              durationMinutes: a.durationMinutes,
            })),
            revisionPoints: packRow.revisionPoints.map((r) => ({
              sortOrder: r.sortOrder,
              sliceKey: r.sliceKey,
              point: fixLibraryTextEncoding(r.point),
            })),
          }
        : null,
    };
  }

  async getPlannerChapterTeachingPackDebug(
    user: AuthUser,
    plannerId: string,
    versionId: string,
    chapterKey: string,
  ) {
    const schoolId = this.tenant.requireSchoolId(user);
    const planner = await this.prisma.academicPlanner.findFirst({
      where: { id: plannerId, schoolId },
      select: { libraryBookId: true },
    });
    if (!planner?.libraryBookId) {
      throw new NotFoundException({ code: 'PLANNER_NOT_FOUND', message: 'Planner not found' });
    }
    const chapter = await this.prisma.plannerChapter.findFirst({
      where: { versionId, chapterKey, version: { plannerId, schoolId } },
    });
    if (!chapter?.libraryBookChapterId) {
      throw new NotFoundException({ code: 'PLANNER_CHAPTER_NOT_FOUND', message: 'Planner chapter not found' });
    }
    const base = await this.getChapterTeachingPackDebug(user, planner.libraryBookId, chapter.libraryBookChapterId);
    return {
      ...base,
      plannerChapter: {
        chapterKey: chapter.chapterKey,
        titleSnapshot: fixLibraryTextEncoding(chapter.titleSnapshot),
        contentHash: chapter.contentHash,
        contentStatus: chapter.contentStatus,
        hashMatchesPack:
          Boolean(base.pack && chapter.contentHash && base.pack.contentHash === chapter.contentHash),
        analysisSource: chapter.analysisSource,
        analysisWarnings: chapter.analysisWarnings,
        analyzedAt: chapter.analyzedAt?.toISOString() ?? null,
        analysis: chapter.analysis,
        activitiesEnabled: chapter.activitiesEnabled,
        activityCount: chapter.activityCount,
      },
    };
  }

  async analyzeChapter(
    user: AuthUser,
    plannerId: string,
    versionId: string,
    chapterKey: string,
    expectedRevision: number,
    force?: boolean,
  ) {
    const schoolId = this.tenant.requireSchoolId(user);
    const { planner, version, chapter } = await this.loadEditableChapter(
      schoolId,
      plannerId,
      versionId,
      chapterKey,
    );

    const settings = version.settings as PlannerSettings;
    const result = await this.resolveChapterAnalysis(
      schoolId,
      user.id,
      planner,
      chapter,
      settings,
      force,
    );

    await this.prisma.$transaction(async (tx) => {
      const cas = await tx.academicPlannerVersion.updateMany({
        where: {
          id: versionId,
          revision: expectedRevision,
          status: { in: [PlannerVersionStatus.DRAFT, PlannerVersionStatus.CHANGES_REQUESTED] },
        },
        data: { revision: { increment: 1 } },
      });
      if (cas.count === 0) {
        throw new ConflictException({
          error: {
            code: 'PLANNER_VERSION_CONFLICT',
            message: 'Planner was updated elsewhere',
            details: { currentRevision: version.revision },
          },
        });
      }

      await tx.plannerChapter.update({
        where: { id: chapter.id },
        data: {
          analysis: result.analysis as Prisma.InputJsonValue,
          analysisSource: result.source,
          analysisWarnings: result.warnings as Prisma.InputJsonValue,
          analyzedAt: new Date(),
        },
      });

      if (chapter.activityCount !== 0 && result.analysis.activitySuggestions?.length) {
        await tx.plannerActivity.deleteMany({ where: { versionId, plannerChapterId: chapter.id } });
        await tx.plannerActivity.createMany({
          data: result.analysis.activitySuggestions.slice(0, 5).map((a, i) => ({
            versionId,
            plannerChapterId: chapter.id,
            activityKey: randomUUID(),
            title: a.title,
            description: a.description,
            minutes: a.minutes,
            afterPortionKey: a.afterPortionKey,
            optional: true,
            sortOrder: i,
            source: result.source,
          })),
        });
      }
    });

    return this.planners.getVersionPayload(user, plannerId, versionId);
  }

  async generate(user: AuthUser, plannerId: string, versionId: string, expectedRevision: number) {
    const inflight = this.generateInflight.get(versionId);
    if (inflight) return inflight;
    const run = this.executeGenerate(user, plannerId, versionId, expectedRevision);
    this.generateInflight.set(versionId, run);
    try {
      return await run;
    } finally {
      if (this.generateInflight.get(versionId) === run) {
        this.generateInflight.delete(versionId);
      }
    }
  }

  private async executeGenerate(user: AuthUser, plannerId: string, versionId: string, expectedRevision: number) {
    const schoolId = this.tenant.requireSchoolId(user);
    const planner = await this.prisma.academicPlanner.findFirst({
      where: { id: plannerId, schoolId },
      include: {
        subject: true,
        section: { include: { grade: true } },
      },
    });
    if (!planner) throw new NotFoundException({ code: 'PLANNER_NOT_FOUND', message: 'Planner not found' });

    const version = await this.prisma.academicPlannerVersion.findFirst({
      where: { id: versionId, plannerId },
      include: {
        chapters: { orderBy: { sortOrder: 'asc' }, include: { activities: true } },
      },
    });
    if (!version) throw new NotFoundException({ code: 'PLANNER_VERSION_NOT_FOUND', message: 'Version not found' });

    if (version.origin === PlannerVersionOrigin.RECOVERY) {
      throw new UnprocessableEntityException({
        code: 'USE_RECOVERY_REGENERATE',
        message: 'Use recovery regenerate for recovery proposals',
      });
    }

    if (version.revision !== expectedRevision) {
      const existingLessons = await this.prisma.plannerLesson.count({ where: { versionId } });
      if (existingLessons > 0) {
        return this.planners.getVersionPayload(user, plannerId, versionId);
      }
      throw new ConflictException({
        error: {
          code: 'PLANNER_VERSION_CONFLICT',
          message: 'Planner was updated elsewhere',
        },
      });
    }

    let settings = version.settings as PlannerSettings;
    let chapters = await this.ensureChaptersAnalyzed(
      schoolId,
      user,
      planner,
      versionId,
      version.chapters,
      settings,
    );
    const unanalyzed = chapters.filter((c) => !c.analysis);
    if (unanalyzed.length) {
      throw new UnprocessableEntityException({
        code: 'CHAPTER_NOT_ANALYZED',
        message: 'Analyze all chapters before generating the schedule',
        details: {
          chapterKeys: unanalyzed.map((c) => c.chapterKey),
          chapterTitles: unanalyzed.map((c) => c.titleSnapshot),
        },
      });
    }
    const settingsRow = await this.prisma.schoolSettings.findUnique({ where: { schoolId } });
    const tz = settingsRow?.timezone ?? DEFAULT_SCHOOL_TIMEZONE;

    const hasSubjectSlots = await subjectHasPublishedTimetableSlots(this.resolver, {
      schoolId,
      sectionId: planner.sectionId,
      academicYearId: planner.academicYearId,
      subjectId: planner.subjectId,
      referenceDateIso: planner.startDate.toISOString().slice(0, 10),
    });
    const fallbackApplied = applyDefaultTimetableFallback(settings, {
      gradeHasPeriodTimetable: planner.section.grade.hasPeriodTimetable,
      hasSubjectTimetableSlots: hasSubjectSlots,
    });
    settings = fallbackApplied.settings;

    let slotResult: Awaited<ReturnType<typeof buildPlannerTeachingSlots>>;
    try {
      slotResult = await buildPlannerTeachingSlots(
        { resolver: this.resolver, prisma: this.prisma },
        {
          schoolId,
          sectionId: planner.sectionId,
          academicYearId: planner.academicYearId,
          gradeHasPeriodTimetable: planner.section.grade.hasPeriodTimetable,
          subjectId: planner.subjectId,
          startDate: planner.startDate.toISOString().slice(0, 10),
          lastTeachingDate: settings.lastTeachingDate,
          settings,
          timezone: tz,
          section: {
            id: planner.sectionId,
            gradeId: planner.section.gradeId,
            branchId: planner.section.branchId,
          },
        },
      );
    } catch (error) {
      if (isTimetableRequiredError(error)) {
        throw new UnprocessableEntityException({
          code: 'TIMETABLE_REQUIRED',
          message:
            'No published timetable periods were found for this class and subject. Publish a timetable or set fallback periods per week when creating the planner.',
          details: (error as Error & { details?: unknown }).details,
        });
      }
      throw error;
    }

    const packsForDayPlan = await loadTeachingPacksByChapterIds(
      this.prisma,
      chapters.map((c) => c.libraryBookChapterId).filter((id): id is string => Boolean(id)),
    );

    const chapterTextsByLibraryId = new Map<string, string>();
    for (const ch of chapters) {
      if (!ch.libraryBookChapterId) continue;
      const loaded = await this.content.loadChapterText(schoolId, ch.libraryBookChapterId);
      chapterTextsByLibraryId.set(ch.libraryBookChapterId, loaded.text);
    }

    const generatingLibraryChapterIds = new Set<string>();
    const refreshChapters: Array<ActivityRefreshChapter & { libraryBookChapterId: string }> = [];
    for (const ch of chapters) {
      if (!ch.libraryBookChapterId) continue;
      const pack = packsForDayPlan.get(ch.libraryBookChapterId);
      const chapterText = chapterTextsByLibraryId.get(ch.libraryBookChapterId) ?? '';
      const showable = Boolean(
        pack &&
          chooseShowableChapterActivity({
            activities: pack.activities,
            chapterText,
          }),
      );
      const stale =
        !pack ||
        packNeedsRefresh({
          storedHash: pack.contentHash,
          storedPromptVersion: pack.promptVersion,
          contentHash: ch.contentHash ?? pack.contentHash,
          promptVersion: CHAPTER_TEACHING_PACK_PROMPT_VERSION,
        });
      if (!showable) generatingLibraryChapterIds.add(ch.libraryBookChapterId);
      if (!showable || stale) {
        refreshChapters.push({
          id: ch.libraryBookChapterId,
          libraryBookChapterId: ch.libraryBookChapterId,
          title: ch.titleSnapshot,
          hadShowable: showable,
        });
      }
    }

    const dayPlan = generateDayPlanFromTeachingPacks({
      chapters: chapters.map((c) => ({
        chapterKey: c.chapterKey,
        titleSnapshot: c.titleSnapshot,
        libraryBookChapterId: c.libraryBookChapterId,
        contentHash: c.contentHash,
        sortOrder: c.sortOrder,
      })),
      packsByChapterId: packsForDayPlan,
      chapterTextsByLibraryId,
      subjectName: planner.subject.name,
      teachingSlots: slotResult.slots,
      settings,
      timetableSource: slotResult.timetableSource,
      generatingLibraryChapterIds,
    });

    const hasLibraryChapters = chapters.some((chapter) => chapter.libraryBookChapterId);
    let generated = dayPlan;
    if (!generated) {
      if (hasLibraryChapters) {
        throw new UnprocessableEntityException({
          code: 'DAY_PLAN_UNAVAILABLE',
          message: 'The day plan could not be built from the selected library chapters.',
        });
      }
      generated = (() => {
        const chaptersForEngine: ChapterForSegments[] = chapters.map((c) => {
          const analysis = c.analysis as ChapterForSegments['analysis'];
          return {
            chapterKey: c.chapterKey,
            title: c.titleSnapshot,
            required: c.required,
            activitiesEnabled: c.activitiesEnabled,
            analysis,
            activities: c.activities.map((a) => ({
              activityKey: a.activityKey,
              title: a.title,
              minutes: a.minutes,
              afterPortionKey: a.afterPortionKey,
              optional: a.optional,
            })),
          };
        });
        return generateSchedule({
          chapters: chaptersForEngine,
          teachingSlots: slotResult.slots,
          settings,
          timetableSource: slotResult.timetableSource,
        });
      })();
    }
    const plan = generated;
    if (!plan) {
      throw new UnprocessableEntityException({
        code: 'DAY_PLAN_UNAVAILABLE',
        message: 'The day plan could not be built from the selected chapters.',
      });
    }
    if (slotResult.warnings.length) {
      plan.summary.warnings.push(...slotResult.warnings);
    }
    if (refreshChapters.length) {
      plan.summary.warnings.push({
        code: 'ACTIVITY_REFRESH_RUNNING',
        message: 'Activity days fill in as each chapter pack is ready.',
      });
    }
    if (fallbackApplied.applied) {
      plan.summary.warnings.push({
        code: 'TIMETABLE_ASSUMED',
        message: 'Using assumed periods per week because no timetable slots exist for this subject.',
      });
    }

    const examRisk: PlannerExamRisk =
      plan.summary.feasibility === 'INFEASIBLE'
        ? PlannerExamRisk.HIGH
        : plan.summary.feasibility === 'AT_RISK'
          ? PlannerExamRisk.MEDIUM
          : PlannerExamRisk.LOW;

    await this.prisma.$transaction(async (tx) => {
      const cas = await tx.academicPlannerVersion.updateMany({
        where: {
          id: versionId,
          revision: expectedRevision,
          status: { in: [PlannerVersionStatus.DRAFT, PlannerVersionStatus.CHANGES_REQUESTED] },
        },
        data: {
          revision: { increment: 1 },
          summary: plan.summary as Prisma.InputJsonValue,
          examRisk,
          ...(fallbackApplied.applied ? { settings: settings as Prisma.InputJsonValue } : {}),
        },
      });
      if (cas.count === 0) {
        const existingLessons = await tx.plannerLesson.count({ where: { versionId } });
        if (existingLessons > 0) return;
        throw new ConflictException({
          error: {
            code: 'PLANNER_VERSION_CONFLICT',
            message: 'Planner was updated elsewhere',
          },
        });
      }
      await tx.plannerLesson.deleteMany({ where: { versionId, frozen: false } });
      const chapterIdByKey = new Map(chapters.map((c) => [c.chapterKey, c.id]));
      await tx.plannerLesson.createMany({
        data: plan.lessons.map((l, sequence) => ({
          versionId,
          plannerChapterId: l.chapterKey ? chapterIdByKey.get(l.chapterKey) ?? null : null,
          lessonKey: l.lessonKey,
          sequence,
          kind: l.kind,
          title: l.title,
          primaryStage: l.primaryStage,
          stages: l.stages as Prisma.InputJsonValue,
          objectives: l.objectives as Prisma.InputJsonValue,
          portionKeys: l.portionKeys as Prisma.InputJsonValue,
          dependsOnKeys: l.dependsOnKeys as Prisma.InputJsonValue,
          plannedMinutes: l.plannedMinutes,
          scheduledDate: l.scheduledDate ? new Date(`${l.scheduledDate}T00:00:00.000Z`) : null,
          periodNumber: l.periodNumber,
          slotStartTime: l.slotStartTime,
          slotEndTime: l.slotEndTime,
          frozen: l.frozen,
          isContinuation: l.isContinuation,
          notes: l.notes ?? null,
        })),
      });
    });

    const payload = await this.planners.getVersionPayload(user, plannerId, versionId);
    if (refreshChapters.length && !this.activityRefreshInflight.has(versionId)) {
      const { body, refresh } = calendarThenActivityRefresh(payload, () =>
        this.refreshActivityChapters(schoolId, versionId, refreshChapters),
      );
      this.activityRefreshInflight.add(versionId);
      void refresh.finally(() => {
        this.activityRefreshInflight.delete(versionId);
      });
      return body;
    }
    return payload;
  }

  private async refreshActivityChapters(
    schoolId: string,
    versionId: string,
    chapters: Array<ActivityRefreshChapter & { libraryBookChapterId: string }>,
  ) {
    await refreshActivityChaptersInOrder(chapters, {
      refresh: async (chapter) => {
        try {
          await refreshChapterTeachingPack(this.prisma, chapter.id);
        } catch (error) {
          throw error;
        }
        const placed = await this.placeShowableActivity(schoolId, versionId, chapter.id, chapter.title);
        if (placed) return { status: 'showable' as const };
        const pack = await loadTeachingPacksByChapterIds(this.prisma, [chapter.id]);
        const saved = pack.get(chapter.id);
        const text = await this.content.loadChapterText(schoolId, chapter.id);
        const failures = (saved?.activities ?? []).flatMap((activity) =>
          explainShowableSavedActivityFailures(activity, text.text),
        );
        return {
          status: 'rejected' as const,
          reason: failures[0] ?? `The activity for ${chapter.title} did not pass the teaching check.`,
        };
      },
      onFailure: async (chapter, note) => {
        await this.writeActivityDayNote(versionId, chapter.id, note, chapter.title);
      },
    });
  }

  private async placeShowableActivity(
    schoolId: string,
    versionId: string,
    libraryBookChapterId: string,
    chapterTitle: string,
  ): Promise<boolean> {
    const packs = await loadTeachingPacksByChapterIds(this.prisma, [libraryBookChapterId]);
    const pack = packs.get(libraryBookChapterId);
    if (!pack) return false;
    const loaded = await this.content.loadChapterText(schoolId, libraryBookChapterId);
    const selected = chooseShowableChapterActivity({
      activities: pack.activities,
      chapterText: loaded.text,
    });
    if (!selected) return false;
    const day = activityDayNotes({
      chapterTitle,
      activities: pack.activities,
      chapterText: loaded.text,
      periodMinutes: 40,
    });
    await this.writeActivityDayNote(versionId, libraryBookChapterId, day.notes, day.title);
    return true;
  }

  private async writeActivityDayNote(
    versionId: string,
    libraryBookChapterId: string,
    notes: string,
    titleSuffix: string,
  ) {
    const lessons = await this.prisma.plannerLesson.findMany({
      where: {
        versionId,
        kind: PlannerLessonKind.ACTIVITY,
        chapter: { libraryBookChapterId },
      },
      select: { id: true, title: true },
    });
    for (const lesson of lessons) {
      const marker = ' · ';
      const head = lesson.title.includes(marker) ? lesson.title.slice(0, lesson.title.lastIndexOf(marker)) : lesson.title;
      await this.prisma.plannerLesson.update({
        where: { id: lesson.id },
        data: {
          notes,
          title: `${head}${marker}${titleSuffix.slice(0, 80)}`.slice(0, 255),
          objectives: [titleSuffix.slice(0, 180)] as Prisma.InputJsonValue,
        },
      });
    }
  }

  async updateLesson(
    user: AuthUser,
    plannerId: string,
    versionId: string,
    lessonKey: string,
    expectedRevision: number,
    dto: {
      title?: string;
      objectives?: string[];
      notes?: string;
      kind?: 'TEACHING' | 'ACTIVITY' | 'REVISION' | 'ASSESSMENT';
    },
  ) {
    const schoolId = this.tenant.requireSchoolId(user);
    const actor = await this.access.resolveActor(user);
    const planner = await this.prisma.academicPlanner.findFirst({ where: { id: plannerId, schoolId } });
    if (!planner) throw new NotFoundException({ code: 'PLANNER_NOT_FOUND', message: 'Planner not found' });
    const version = await this.prisma.academicPlannerVersion.findFirst({ where: { id: versionId, plannerId } });
    if (!version) throw new NotFoundException({ code: 'PLANNER_VERSION_NOT_FOUND', message: 'Version not found' });
    if (!this.access.computePermissions(actor, planner, version).canEdit) {
      throw new ForbiddenException({ code: 'PLANNER_FORBIDDEN', message: 'You cannot edit this planner' });
    }

    const lesson = await this.prisma.plannerLesson.findFirst({ where: { versionId, lessonKey } });
    if (!lesson) throw new NotFoundException({ code: 'LESSON_NOT_FOUND', message: 'Lesson not found' });

    await this.prisma.$transaction(async (tx) => {
      const cas = await tx.academicPlannerVersion.updateMany({
        where: {
          id: versionId,
          revision: expectedRevision,
          status: { in: [PlannerVersionStatus.DRAFT, PlannerVersionStatus.CHANGES_REQUESTED] },
        },
        data: { revision: { increment: 1 } },
      });
      if (cas.count === 0) {
        throw new ConflictException({
          error: { code: 'PLANNER_VERSION_CONFLICT', message: 'Planner was updated elsewhere' },
        });
      }
      await tx.plannerLesson.update({
        where: { id: lesson.id },
        data: {
          ...(dto.title != null ? { title: dto.title.slice(0, 255) } : {}),
          ...(dto.objectives != null ? { objectives: dto.objectives as Prisma.InputJsonValue } : {}),
          ...(dto.notes != null ? { notes: dto.notes } : {}),
          ...(dto.kind != null ? { kind: dto.kind } : {}),
        },
      });
    });

    return this.planners.getVersionPayload(user, plannerId, versionId);
  }

  async moveLessonToSlot(
    user: AuthUser,
    plannerId: string,
    versionId: string,
    lessonKey: string,
    expectedRevision: number,
    target: { date: string; periodNumber: number },
  ) {
    const schoolId = this.tenant.requireSchoolId(user);
    const actor = await this.access.resolveActor(user);
    const planner = await this.prisma.academicPlanner.findFirst({
      where: { id: plannerId, schoolId },
      include: { section: { include: { grade: true } } },
    });
    if (!planner) throw new NotFoundException({ code: 'PLANNER_NOT_FOUND', message: 'Planner not found' });
    const version = await this.prisma.academicPlannerVersion.findFirst({
      where: { id: versionId, plannerId },
      include: { lessons: { orderBy: { sequence: 'asc' } } },
    });
    if (!version) throw new NotFoundException({ code: 'PLANNER_VERSION_NOT_FOUND', message: 'Version not found' });
    if (!this.access.computePermissions(actor, planner, version).canEdit) {
      throw new ForbiddenException({ code: 'PLANNER_FORBIDDEN', message: 'You cannot edit this planner' });
    }

    const settings = version.settings as PlannerSettings;
    const settingsRow = await this.prisma.schoolSettings.findUnique({ where: { schoolId } });
    const tz = settingsRow?.timezone ?? DEFAULT_SCHOOL_TIMEZONE;

    const slotResult = await buildPlannerTeachingSlots(
      { resolver: this.resolver, prisma: this.prisma },
      {
        schoolId,
        sectionId: planner.sectionId,
        academicYearId: planner.academicYearId,
        gradeHasPeriodTimetable: planner.section.grade.hasPeriodTimetable,
        subjectId: planner.subjectId,
        startDate: planner.startDate.toISOString().slice(0, 10),
        lastTeachingDate: settings.lastTeachingDate,
        settings,
        timezone: tz,
        section: {
          id: planner.sectionId,
          gradeId: planner.section.gradeId,
          branchId: planner.section.branchId,
        },
      },
    );

    const drafts = version.lessons.map((l) => ({
      lessonKey: l.lessonKey,
      chapterKey: null as string | null,
      sequence: l.sequence,
      kind: l.kind,
      title: l.title,
      primaryStage: l.primaryStage,
      stages: l.stages as ScheduleLessonDraft['stages'],
      objectives: l.objectives as string[],
      portionKeys: l.portionKeys as string[],
      dependsOnKeys: l.dependsOnKeys as string[],
      plannedMinutes: l.plannedMinutes,
      scheduledDate: l.scheduledDate?.toISOString().slice(0, 10) ?? null,
      periodNumber: l.periodNumber,
      slotStartTime: l.slotStartTime,
      slotEndTime: l.slotEndTime,
      frozen: l.frozen,
      isContinuation: l.isContinuation,
      notes: l.notes,
    }));

    const { lessons, violations } = moveLessonOnSlots(drafts, slotResult.slots, lessonKey, target, 'SINGLE');
    if (violations.length) {
      throw new UnprocessableEntityException({
        code: 'LESSON_MOVE_BLOCKED',
        message: 'Cannot move lesson to that slot',
        details: violations,
      });
    }

    await this.prisma.$transaction(async (tx) => {
      const cas = await tx.academicPlannerVersion.updateMany({
        where: {
          id: versionId,
          revision: expectedRevision,
          status: { in: [PlannerVersionStatus.DRAFT, PlannerVersionStatus.CHANGES_REQUESTED] },
        },
        data: { revision: { increment: 1 } },
      });
      if (cas.count === 0) {
        throw new ConflictException({
          error: { code: 'PLANNER_VERSION_CONFLICT', message: 'Planner was updated elsewhere' },
        });
      }
      for (const l of lessons) {
        await tx.plannerLesson.updateMany({
          where: { versionId, lessonKey: l.lessonKey },
          data: {
            scheduledDate: l.scheduledDate ? new Date(`${l.scheduledDate}T00:00:00.000Z`) : null,
            periodNumber: l.periodNumber,
            slotStartTime: l.slotStartTime,
            slotEndTime: l.slotEndTime,
            sequence: l.sequence,
          },
        });
      }
    });

    return this.planners.getVersionPayload(user, plannerId, versionId);
  }

  async regenerateLesson(
    user: AuthUser,
    plannerId: string,
    versionId: string,
    lessonKey: string,
    expectedRevision: number,
    options?: { regenerateActivity?: boolean },
  ) {
    const schoolId = this.tenant.requireSchoolId(user);
    const actor = await this.access.resolveActor(user);
    const planner = await this.prisma.academicPlanner.findFirst({
      where: { id: plannerId, schoolId },
      include: { subject: true },
    });
    if (!planner) throw new NotFoundException({ code: 'PLANNER_NOT_FOUND', message: 'Planner not found' });
    const version = await this.prisma.academicPlannerVersion.findFirst({ where: { id: versionId, plannerId } });
    if (!version) throw new NotFoundException({ code: 'PLANNER_VERSION_NOT_FOUND', message: 'Version not found' });
    if (!this.access.computePermissions(actor, planner, version).canEdit) {
      throw new ForbiddenException({ code: 'PLANNER_FORBIDDEN', message: 'You cannot edit this planner' });
    }

    const lesson = await this.prisma.plannerLesson.findFirst({
      where: { versionId, lessonKey },
      include: { chapter: true },
    });
    if (!lesson?.chapter?.libraryBookChapterId) {
      throw new UnprocessableEntityException({
        code: 'LESSON_REGENERATE_UNAVAILABLE',
        message: 'This lesson is not linked to a library chapter teaching pack.',
      });
    }

    const packs = await loadTeachingPacksByChapterIds(this.prisma, [lesson.chapter.libraryBookChapterId]);
    const pack = packs.get(lesson.chapter.libraryBookChapterId);
    if (!pack || pack.contentHash !== lesson.chapter.contentHash) {
      throw new UnprocessableEntityException({
        code: 'TEACHING_PACK_STALE',
        message: 'Teaching pack missing or out of date for this chapter.',
      });
    }

    const settings = version.settings as PlannerSettings;
    const periodMinutes = settings.fallbackPeriodMinutes ?? 40;
    const portionKeys = lesson.portionKeys as string[];
    const dayMatch = /^Day\s+(\d+)/i.exec(lesson.title);
    const dayLabel = dayMatch ? `Day ${dayMatch[1]}` : 'Day';

    let kind = lesson.kind;
    let portionKeysUse = [...portionKeys];
    if (options?.regenerateActivity) {
      kind = PlannerLessonKind.ACTIVITY;
      portionKeysUse = ['activity:0'];
    }

    const loadedText = await this.content.loadChapterText(
      schoolId,
      lesson.chapter.libraryBookChapterId,
    );
    const plannerRow = await this.prisma.academicPlanner.findUniqueOrThrow({
      where: { id: plannerId },
      select: { subject: { select: { name: true } } },
    });
    const siblings = await this.prisma.plannerChapter.findMany({
      where: { versionId },
      select: { id: true, sortOrder: true },
      orderBy: { sortOrder: 'asc' },
    });
    const assigned = assignActivityFormatIndexes(siblings.map((chapter) => chapter.sortOrder));
    const lessonChapter = lesson.chapter;
    const chapterPos = siblings.findIndex((chapter) => chapter.id === lessonChapter.id);
    const rebuilt = rebuildLessonFromPack({
      pack,
      chapterTitle: lesson.chapter.titleSnapshot,
      chapterText: loadedText.text,
      subjectName: plannerRow.subject.name,
      portionKeys: portionKeysUse,
      kind,
      periodMinutes,
      dayLabel,
      activityFormatIndex: chapterPos >= 0 ? assigned[chapterPos] : 0,
    });

    await this.prisma.$transaction(async (tx) => {
      const cas = await tx.academicPlannerVersion.updateMany({
        where: {
          id: versionId,
          revision: expectedRevision,
          status: { in: [PlannerVersionStatus.DRAFT, PlannerVersionStatus.CHANGES_REQUESTED] },
        },
        data: { revision: { increment: 1 } },
      });
      if (cas.count === 0) {
        throw new ConflictException({
          error: { code: 'PLANNER_VERSION_CONFLICT', message: 'Planner was updated elsewhere' },
        });
      }
      await tx.plannerLesson.update({
        where: { id: lesson.id },
        data: {
          title: rebuilt.title.slice(0, 255),
          kind: rebuilt.kind,
          primaryStage: rebuilt.primaryStage,
          stages: rebuilt.stages as Prisma.InputJsonValue,
          objectives: rebuilt.objectives as Prisma.InputJsonValue,
          plannedMinutes: rebuilt.plannedMinutes,
          notes: rebuilt.notes,
          portionKeys: portionKeysUse as Prisma.InputJsonValue,
        },
      });
    });

    return this.planners.getVersionPayload(user, plannerId, versionId);
  }

  private async resolveChapterAnalysis(
    schoolId: string,
    userId: string,
    planner: {
      subject: { name: string };
      section: { grade: { level: number; name: string }; name: string };
    },
    chapter: {
      titleSnapshot: string;
      libraryBookChapterId: string | null;
      contentHash: string | null;
      contentStatus: PlannerContentStatus;
      activityCount: number;
      activitiesEnabled: boolean;
    },
    settings: PlannerSettings,
    force?: boolean,
  ) {
    const periodMinutes = settings.fallbackPeriodMinutes ?? 40;

    if (!force && chapter.libraryBookChapterId) {
      const packs = await loadTeachingPacksByChapterIds(this.prisma, [chapter.libraryBookChapterId]);
      const pack = packs.get(chapter.libraryBookChapterId);
      if (pack) {
        const fromPack = analysisFromTeachingPack({
          pack,
          chapterTitle: chapter.titleSnapshot,
          subjectName: planner.subject.name,
          periodMinutes,
          activitiesEnabled: chapter.activitiesEnabled,
          activityCount: chapter.activityCount,
          contentHash: chapter.contentHash,
        });
        if (fromPack) {
          return fromPack;
        }
      }
    }

    const loaded = chapter.libraryBookChapterId
      ? await this.content.loadChapterText(schoolId, chapter.libraryBookChapterId)
      : { title: chapter.titleSnapshot, text: '', wordCount: 0 };

    return this.analysis.analyze({
      schoolId,
      userId,
      chapterTitle: chapter.titleSnapshot,
      chapterText: loaded.text,
      subjectName: planner.subject.name,
      classLabel: gradeClassLabel(planner.section),
      gradeLevel: planner.section.grade.level,
      periodMinutes,
      activityCount: chapter.activityCount,
      activitiesEnabled: chapter.activitiesEnabled,
      contentMissing: chapter.contentStatus === PlannerContentStatus.MISSING,
      force,
    });
  }

  private async persistChapterAnalysis(
    versionId: string,
    chapter: {
      id: string;
      activitiesEnabled: boolean;
      activityCount: number;
    },
    result: {
      analysis: PlannerChapterAnalysis;
      source: PlannerAnalysisSource;
      warnings: Array<{ code: string; message: string }>;
    },
  ) {
    await this.prisma.$transaction(async (tx) => {
      await tx.plannerChapter.update({
        where: { id: chapter.id },
        data: {
          analysis: result.analysis as Prisma.InputJsonValue,
          analysisSource: result.source,
          analysisWarnings: result.warnings as Prisma.InputJsonValue,
          analyzedAt: new Date(),
        },
      });

      if (chapter.activityCount !== 0 && result.analysis.activitySuggestions?.length) {
        await tx.plannerActivity.deleteMany({ where: { versionId, plannerChapterId: chapter.id } });
        await tx.plannerActivity.createMany({
          data: result.analysis.activitySuggestions.slice(0, 5).map((a, i) => ({
            versionId,
            plannerChapterId: chapter.id,
            activityKey: randomUUID(),
            title: a.title,
            description: a.description,
            minutes: a.minutes,
            afterPortionKey: a.afterPortionKey,
            optional: true,
            sortOrder: i,
            source: result.source,
          })),
        });
      }
    });
  }

  private async ensureChaptersAnalyzed(
    schoolId: string,
    user: AuthUser,
    planner: {
      subject: { name: string };
      section: { grade: { level: number; name: string }; name: string };
    },
    versionId: string,
    chapters: Array<{
      id: string;
      chapterKey: string;
      titleSnapshot: string;
      libraryBookChapterId: string | null;
      contentHash: string | null;
      contentStatus: PlannerContentStatus;
      activityCount: number;
      activitiesEnabled: boolean;
      analysis: Prisma.JsonValue | null;
    }>,
    settings: PlannerSettings,
  ) {
    const periodMinutes = settings.fallbackPeriodMinutes ?? 40;
    const libraryIds = chapters.map((c) => c.libraryBookChapterId).filter((id): id is string => Boolean(id));
    const packs = await loadTeachingPacksByChapterIds(this.prisma, libraryIds);

    for (const chapter of chapters) {
      const libId = chapter.libraryBookChapterId;
      const pack = libId ? packs.get(libId) : undefined;
      const fromPack =
        pack &&
        analysisFromTeachingPack({
          pack,
          chapterTitle: chapter.titleSnapshot,
          subjectName: planner.subject.name,
          periodMinutes,
          activitiesEnabled: chapter.activitiesEnabled,
          activityCount: chapter.activityCount,
          contentHash: chapter.contentHash,
        });

      if (fromPack) {
        await this.persistChapterAnalysis(versionId, chapter, fromPack);
        continue;
      }

      if (chapter.analysis) continue;

      const result = await this.resolveChapterAnalysis(
        schoolId,
        user.id,
        planner,
        chapter,
        settings,
        false,
      );
      await this.persistChapterAnalysis(versionId, chapter, result);
    }

    return this.prisma.plannerChapter.findMany({
      where: { versionId },
      orderBy: { sortOrder: 'asc' },
      include: { activities: true },
    });
  }

  private async loadEditableChapter(
    schoolId: string,
    plannerId: string,
    versionId: string,
    chapterKey: string,
  ) {
    const planner = await this.prisma.academicPlanner.findFirst({
      where: { id: plannerId, schoolId },
      include: {
        subject: true,
        section: { include: { grade: true } },
      },
    });
    if (!planner) throw new NotFoundException({ code: 'PLANNER_NOT_FOUND', message: 'Planner not found' });

    const version = await this.prisma.academicPlannerVersion.findFirst({
      where: { id: versionId, plannerId, schoolId },
    });
    if (!version) throw new NotFoundException({ code: 'PLANNER_VERSION_NOT_FOUND', message: 'Version not found' });
    if (version.status !== PlannerVersionStatus.DRAFT && version.status !== PlannerVersionStatus.CHANGES_REQUESTED) {
      throw new ConflictException({ code: 'VERSION_NOT_EDITABLE', message: 'Version is not editable' });
    }

    const chapter = await this.prisma.plannerChapter.findFirst({
      where: { versionId, chapterKey },
    });
    if (!chapter) throw new NotFoundException({ code: 'CHAPTER_NOT_FOUND', message: 'Chapter not found' });

    return { planner, version, chapter };
  }

}

function teachingPackStringArray(value: unknown): string[] {
  return teacherGuideBullets(value).map((s) => fixLibraryTextEncoding(s));
}
