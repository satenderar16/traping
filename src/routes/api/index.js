import { Router } from 'express';
import studentRouter from './student.route.js';

import receiptRouter from './receipt.route.js';
import feeRoute from './fee.route.js';
import subjectRoute from './subject.route.js';
import classRoute from './class.route.js';
import academicYearRoute from './academic-year.route.js';

const router = Router();

router.use('/students', studentRouter);
router.use('/receipts',receiptRouter);
router.use('/fees', feeRoute);
router.use('/subjects',subjectRoute);
router.use('/classes',classRoute);
router.use('/academic-years',academicYearRoute)



export default router;