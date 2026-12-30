import { Router } from 'express';
import studentRouter from './student.route.js';
import classRouter from './class.route.js';
import subjectRouter from './subject.route.js';
import feeRouter from './fee.route.js';
import enrollmentRouter from '../admin/enrollment.route.js';
import academicYearRouter from './academic-year.route.js';
import batchRouter from './batch.route.js';

const router = Router();

router.use('/students', studentRouter);
router.use('/classes', classRouter);
router.use('/subjects', subjectRouter);
router.use('/fees', feeRouter);
router.use('/enrollments',enrollmentRouter);
router.use('/academic-years', academicYearRouter);
router.use('/batches',batchRouter);

export default router;