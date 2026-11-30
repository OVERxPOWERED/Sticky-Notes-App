const Note = require('../models/Note');
const { getCached, setCache, invalidateCache } = require('../middleware/cache');

class NoteSearchService {
  static async ensureTextIndex() {
    try {
      await Note.collection.createIndex(
        { title: 'text', content: 'text', tags: 'text' },
        { name: 'note_text_index', default_language: 'english' }
      );
    } catch (error) {
      if (error.code !== 85 && error.code !== 86) {
        console.warn('Text index creation warning:', error.message);
      }
    }
  }

  static buildSearchQuery(query, filters = {}) {
    const conditions = [];

    if (query && query.trim()) {
      conditions.push({ $text: { $search: query.trim() } });
    }

    if (filters.category) {
      conditions.push({ category: filters.category });
    }

    if (filters.tags && filters.tags.length > 0) {
      conditions.push({ tags: { $in: filters.tags } });
    }

    if (filters.dateFrom || filters.dateTo) {
      const dateCondition = {};
      if (filters.dateFrom) {
        dateCondition.$gte = new Date(filters.dateFrom);
      }
      if (filters.dateTo) {
        dateCondition.$lte = new Date(filters.dateTo);
      }
      conditions.push({ updatedAt: dateCondition });
    }

    if (filters.isArchived !== undefined) {
      conditions.push({ isArchived: filters.isArchived });
    }

    if (filters.isPinned !== undefined) {
      conditions.push({ isPinned: filters.isPinned });
    }

    return conditions.length > 0 ? { $and: conditions } : {};
  }

  static buildSortStage(sortBy = 'updatedAt', sortOrder = 'desc') {
    const allowedSortFields = ['updatedAt', 'createdAt', 'title'];
    const allowedOrders = ['asc', 'desc'];
    
    const field = allowedSortFields.includes(sortBy) ? sortBy : 'updatedAt';
    const order = allowedOrders.includes(sortOrder.toLowerCase()) ? sortOrder.toLowerCase() : 'desc';
    
    return { [field]: order === 'desc' ? -1 : 1 };
  }

  static async searchNotes(query, filters = {}, pagination = {}) {
    await this.ensureTextIndex();

    const {
      cursor,
      limit = 20,
      sortBy = 'updatedAt',
      sortOrder = 'desc'
    } = pagination;

    const searchQuery = this.buildSearchQuery(query, filters);
    const sortStage = this.buildSortStage(sortBy, sortOrder);

    const cacheKey = `search:${JSON.stringify({ query, filters, pagination })}`;
    const cached = await getCached(cacheKey);
    if (cached) {
      return cached;
    }

    let queryBuilder = Note.find(searchQuery).sort(sortStage);

    if (cursor) {
      try {
        const cursorData = JSON.parse(Buffer.from(cursor, 'base64').toString());
        const { updatedAt, _id } = cursorData;
        
        if (sortOrder === 'desc') {
          queryBuilder = queryBuilder.find({
            $or: [
              { updatedAt: { $lt: new Date(updatedAt) } },
              { updatedAt: new Date(updatedAt), _id: { $lt: _id } }
            ]
          });
        } else {
          queryBuilder = queryBuilder.find({
            $or: [
              { updatedAt: { $gt: new Date(updatedAt) } },
              { updatedAt: new Date(updatedAt), _id: { $gt: _id } }
            ]
          });
        }
      } catch (error) {
        console.warn('Invalid cursor, ignoring:', error.message);
      }
    }

    const notes = await queryBuilder.limit(limit + 1).lean();

    let nextCursor = null;
    if (notes.length > limit) {
      const lastNote = notes[limit - 1];
      nextCursor = Buffer.from(JSON.stringify({
        updatedAt: lastNote.updatedAt.toISOString(),
        _id: lastNote._id.toString()
      })).toString('base64');
      notes.pop();
    }

    const result = {
      notes,
      pagination: {
        nextCursor,
        hasMore: !!nextCursor,
        limit
      }
    };

    await setCache(cacheKey, result, 300);
    return result;
  }

  static async searchNotesCount(query, filters = {}) {
    await this.ensureTextIndex();
    const searchQuery = this.buildSearchQuery(query, filters);
    return Note.countDocuments(searchQuery);
  }

  static async getSuggestions(partialQuery, limit = 10) {
    await this.ensureTextIndex();
    
    if (!partialQuery || partialQuery.trim().length < 2) {
      return [];
    }

    const cacheKey = `suggestions:${partialQuery}:${limit}`;
    const cached = await getCached(cacheKey);
    if (cached) {
      return cached;
    }

    const suggestions = await Note.aggregate([
      { $match: { $text: { $search: partialQuery.trim() } } },
      { $project: { title: 1, tags: 1, score: { $meta: 'textScore' } } },
      { $sort: { score: { $meta: 'textScore' } } },
      { $limit: limit },
      { $project: { title: 1, tags: 1 } }
    ]);

    const uniqueTitles = [...new Set(suggestions.map(s => s.title))].slice(0, limit);
    const uniqueTags = [...new Set(suggestions.flatMap(s => s.tags || []))].slice(0, limit);

    const result = {
      titles: uniqueTitles,
      tags: uniqueTags
    };

    await setCache(cacheKey, result, 600);
    return result;
  }

  static async invalidateSearchCache() {
    await invalidateCache('search:*');
    await invalidateCache('suggestions:*');
  }
}

async function searchNotes(query, filters = {}, pagination = {}) {
  return NoteSearchService.searchNotes(query, filters, pagination);
}

module.exports = {
  NoteSearchService,
  searchNotes
};