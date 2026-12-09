import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { connectDatabase } from '../src/server/db';
import { learningState, advanceLearning } from '../src/server/learning';
import { recognizePriorLearning } from '../src/server/prior-learning';
import { nextCard, progressFor } from '../src/server/reviews';
import { learningParts } from '../src/shared/learning';
import { priorTargets } from '../src/shared/prior-learning';
import { learningFixture } from './helpers/learning-fixture';
import { disposableDatabase } from './helpers/disposable-database';

const url = process.env.JAPANESE_INTEGRATION_DATABASE_URL;
(url ? describe : describe.skip)('lesson progress and embedded video boundaries', () => {
  const db = connectDatabase(url!), users: string[] = [];
  const course = learningFixture(), source = course.learning[0]!;
  const later = structuredClone(source);
  later.lessonId = 'marugoto.starter-a1.lesson.07';
  later.goals = [{ ...later.goals[0]!, id: 'later-goal', videoIds: [], parts: [{ id: 'later-part', words: source.goals.flatMap(g => g.parts.flatMap(p => p.words)) }] }];
  course.learning.push(later);
  const shared = source.goals[0]!.parts[0]!.words[0]!.wordId;
  const owner = async () => {
    const id = crypto.randomUUID(); users.push(id);
    await db.sql`insert into users(id,name,email) values(${id},'Progress fixture',${id + '@example.test'})`;
    return id;
  };
  const cards = (id: string) => db.sql`select item_id,mode,version,card,due from review_states where user_id=${id} order by item_id,mode`;
  beforeAll(() => { if (!disposableDatabase(new URL(url!))) throw new Error('Disposable local DB required'); });
  afterAll(async () => { for (const id of users) await db.sql`delete from users where id=${id}`; await db.sql.close(); });

  test('recognizing one lesson never completes shared words in an untouched later lesson', async () => {
    const id = await owner();
    await recognizePriorLearning(db,id,course,{requestId:crypto.randomUUID(),selection:{lessonId:source.lessonId,scope:'main'}});
    const before = await cards(id), state = await learningState(db,id,course,later.lessonId,false);
    expect(state.partProgress!.every(part => part.completedSteps === 0)).toBe(true);
    expect(state.recognizedSteps).toBe(0);
    expect(state.completed).toBe(false);
    expect(state.step?.id).toBe(learningParts(later)[0]![0]!.id);
    expect((await learningState(db,id,course,source.lessonId,false)).completed).toBe(true);
    expect(await cards(id)).toEqual(before);
    expect((await progressFor(db,id,course)).completedLessons).toBe(1);
  });

  test('ordinary review schedules cannot create course progress after an unrelated prior-learning mark', async () => {
    const id = await owner(), third = source.goals[1]!.parts[0]!.words[0]!.wordId;
    await recognizePriorLearning(db,id,course,{requestId:crypto.randomUUID(),selection:{targets:[{kind:'word',id:shared}]}});
    const card = nextCard(null,3,new Date('2026-01-01'));
    await db.sql`insert into review_states(user_id,item_id,mode,version,card,due) values(${id},${third},'ja-ru',1,${card},${card.due})`;
    const state = await learningState(db,id,course,source.lessonId,false);
    const part = state.partProgress!.find(part => part.partId === source.goals[1]!.parts[0]!.id)!;
    expect(part.completedSteps).toBe(0);
  });

  test('knowing every word and construction does not imply a whole-lesson mark or watched video', async () => {
    const id = await owner();
    await recognizePriorLearning(db,id,course,{requestId:crypto.randomUUID(),selection:{targets:priorTargets(course,{lessonId:source.lessonId,scope:'main'})}});
    const state = await learningState(db,id,course,source.lessonId,false);
    expect(state.completed).toBe(false);
    expect(state.completionBasis).not.toBe('recognized');
    expect(state.step?.kind).toBe('video');
  });

  test('recognizing all vocabulary in a part still presents its video inside the lesson', async () => {
    const id = await owner(), part = source.goals[0]!.parts[0]!;
    const skill = course.exercises.find(exercise => exercise.id === part.construction!.exerciseId)!.skillId;
    await recognizePriorLearning(db,id,course,{requestId:crypto.randomUUID(),selection:{targets:[...part.words.map(word=>({kind:'word' as const,id:word.wordId})),{kind:'grammar',id:skill}]}});
    let state = await learningState(db,id,course,source.lessonId,false);
    expect(state.step?.kind).toBe('video');
    const before = await cards(id);
    const next = await advanceLearning(db,id,course,source.lessonId,{attemptId:crypto.randomUUID(),routeVersion:state.routeVersion,stateVersion:state.version,stepId:state.step!.id,action:'skip'});
    expect(next.state.step?.partId).toBe(source.goals[1]!.parts[0]!.id);
    const [saved]=await db.sql`select state from learning_states where user_id=${id} and lesson_id=${source.lessonId}`;
    expect(saved.state.completedStepIds).toContain(state.step!.id);
    expect(await cards(id)).toEqual(before);
    expect(await db.sql`select 1 from review_attempts where user_id=${id}`).toHaveLength(0);
  });
});
