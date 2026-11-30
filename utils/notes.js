const express = require('express');
const { body, param, query } = require('express-validator');
const { z } = require('zod');
const noteController = require('../controllers/noteController');
const { validate } = require('../middleware/validate');
const { authenticate } = require('../middleware/auth');
const { noteQuerySchema } = require('../validation/noteValidation');
const { searchNotes } = require('../services/noteSearchService');

const router = express.Router();

router.use(authenticate);

/**
 * @openapi
 * /api/notes/search:
 *   get:
 *     summary: Search notes with advanced filters
 *     description: |
 *       Perform full-text search across notes with optional filters for category, tags, and date range.
 *       Supports cursor-based pagination for efficient scrolling through large result sets.
 *     tags:
 *       - Notes
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: q
 *         schema:
 *           type: string
 *         description: Full-text search query (searches title and content)
 *       - in: query
 *         name: category
 *         schema:
 *           type: string
 *         description: Filter by category name
 *       - in: query
 *         name: tags
 *         schema:
 *           type: array
 *           items:
 *             type: string
 *         description: Comma-separated list of tag IDs to filter by
 *       - in: query
 *         name: dateFrom
 *         schema:
 *           type: string
 *           format: date-time
 *         description: Filter notes created/updated after this date (ISO 8601)
 *       - in: query
 *         name: dateTo
 *         schema:
 *           type: string
 *           format: date-time
 *         description: Filter notes created/updated before this date (ISO 8601)
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *         description: Pagination cursor for next page (returned as nextCursor)
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 100
 *           default: 20
 *         description: Maximum number of results to return
 *     responses:
 *       '200':
 *         description: Search results with pagination cursor
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     notes:
 *                       type: array
 *                       items:
 *                         $ref: '#/components/schemas/Note'
 *                     nextCursor:
 *                       type: string
 *                       nullable: true
 *                       description: Cursor for next page, null if no more results
 *                     hasMore:
 *                       type: boolean
 *                       description: Whether more results are available
 *       '400':
 *         description: Invalid query parameters
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ValidationError'
 *       '401':
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '500':
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
const searchQuerySchema = z.object({
  q: z.string().optional(),
  category: z.string().optional(),
  tags: z.array(z.string()).optional(),
  dateFrom: z.string().datetime({ offset: true }).optional(),
  dateTo: z.string().datetime({ offset: true }).optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20)
});

router.get(
  '/search',
  validate(searchQuerySchema),
  async (req, res, next) => {
    try {
      const userId = req.user.id;
      const { q, category, tags, dateFrom, dateTo, cursor, limit } = req.query;

      const result = await searchNotes(userId, {
        query: q,
        category,
        tags: tags ? (Array.isArray(tags) ? tags : tags.split(',').map(t => t.trim()).filter(Boolean)) : [],
        dateFrom: dateFrom ? new Date(dateFrom) : undefined,
        dateTo: dateTo ? new Date(dateTo) : undefined,
        cursor,
        limit
      });

      res.json({
        success: true,
        data: {
          notes: result.notes,
          nextCursor: result.nextCursor,
          hasMore: result.hasMore
        }
      });
    } catch (error) {
      next(error);
    }
  }
);

router.get(
  '/',
  validate(noteQuerySchema),
  async (req, res, next) => {
    try {
      const userId = req.user.id;
      const {
        search,
        page = 1,
        limit = 20,
        tags,
        archived,
        sortBy = 'updatedAt',
        sortOrder = 'desc'
      } = req.query;

      const filters = {
        search,
        page: parseInt(page, 10),
        limit: parseInt(limit, 10),
        tags: tags ? tags.split(',').map(tag => tag.trim()).filter(Boolean) : [],
        archived: archived === 'true' ? true : archived === 'false' ? false : undefined,
        sortBy,
        sortOrder
      };

      const result = await noteController.findAllWithFilters(userId, filters);

      res.json({
        success: true,
        data: result.notes,
        pagination: {
          page: result.page,
          limit: result.limit,
          total: result.total,
          totalPages: result.totalPages,
          hasNext: result.page < result.totalPages,
          hasPrev: result.page > 1
        }
      });
    } catch (error) {
      next(error);
    }
  }
);

router.post(
  '/',
  validate([
    body('title').trim().notEmpty().withMessage('Title is required').isLength({ max: 200 }).withMessage('Title must be at most 200 characters'),
    body('content').optional().isString().withMessage('Content must be a string'),
    body('tags').optional().isArray().withMessage('Tags must be an array'),
    body('tags.*').optional().isMongoId().withMessage('Each tag must be a valid ObjectId'),
    body('isArchived').optional().isBoolean().withMessage('isArchived must be a boolean'),
    body('isPinned').optional().isBoolean().withMessage('isPinned must be a boolean')
  ]),
  noteController.create
);

router.get(
  '/:id',
  validate([
    param('id').isMongoId().withMessage('Invalid note ID')
  ]),
  noteController.findById
);

router.patch(
  '/:id',
  validate([
    param('id').isMongoId().withMessage('Invalid note ID'),
    body('title').optional().trim().notEmpty().withMessage('Title cannot be empty').isLength({ max: 200 }).withMessage('Title must be at most 200 characters'),
    body('content').optional().isString().withMessage('Content must be a string'),
    body('tags').optional().isArray().withMessage('Tags must be an array'),
    body('tags.*').optional().isMongoId().withMessage('Each tag must be a valid ObjectId'),
    body('isArchived').optional().isBoolean().withMessage('isArchived must be a boolean'),
    body('isPinned').optional().isBoolean().withMessage('isPinned must be a boolean')
  ]),
  noteController.update
);

router.delete(
  '/:id',
  validate([
    param('id').isMongoId().withMessage('Invalid note ID')
  ]),
  noteController.delete
);

router.patch(
  '/:id/archive',
  validate([
    param('id').isMongoId().withMessage('Invalid note ID')
  ]),
  noteController.toggleArchive
);

router.patch(
  '/:id/pin',
  validate([
    param('id').isMongoId().withMessage('Invalid note ID')
  ]),
  noteController.togglePin
);

module.exports = router;