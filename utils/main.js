(function () {
    const BASE_URL = '/api/notes';
    let isLoading = false;
    let currentPage = 1;
    let totalPages = 1;
    let currentSearch = '';
    let currentCategoryFilter = 'all';
    let currentTagFilters = new Set();
    let currentDateFrom = '';
    let currentDateTo = '';
    let allTags = new Set();
    let allNotes = [];
    let editingNoteId = null;
    let debounceTimer = null;
    let observer = null;
    let sentinel = null;

    const CATEGORIES = [
        { id: 'personal', label: 'Personal', color: '#e74c3c' },
        { id: 'work', label: 'Work', color: '#3498db' },
        { id: 'study', label: 'Study', color: '#27ae60' },
        { id: 'ideas', label: 'Ideas', color: '#f39c12' },
        { id: 'other', label: 'Other', color: '#9b59b6' }
    ];

    const MAX_TAGS = 10;
    const MAX_TAG_LENGTH = 20;

    const createTB = document.getElementById('createTB');
    const delAll = document.getElementById('delAll');
    const notesAreaFrame = document.getElementById('notesAreaFrame');
    const colorButtons = document.querySelectorAll('.Color');
    const myTBcolor = document.getElementById('myTBcolor');
    const myColor = document.getElementById('myColor');
    const changeBgBtn = document.getElementById('changeBg');
    const deleteArea = document.getElementById('deleteArea');
    const menuBtn = document.getElementById('menuBtn');
    const myColorBox = document.getElementById('myColorBox');
    const buttonPanel = document.getElementById('buttonPanel');

    const searchInput = document.getElementById('searchInput');
    const tagFilter = document.getElementById('tagFilter');
    const categoryFilter = document.getElementById('categoryFilter');
    const dateFromInput = document.getElementById('dateFrom');
    const dateToInput = document.getElementById('dateTo');
    const prevPageBtn = document.getElementById('prevPage');
    const nextPageBtn = document.getElementById('nextPage');
    const pageIndicator = document.getElementById('pageIndicator');
    const loadingSkeleton = document.getElementById('loadingSkeleton');
    const emptyState = document.getElementById('emptyState');
    const filterChipsContainer = document.getElementById('filterChips');
    const clearFiltersBtn = document.getElementById('clearFilters');

    const noteModal = document.getElementById('noteModal');
    const noteModalTitle = document.getElementById('noteModalTitle');
    const noteContent = document.getElementById('noteContent');
    const noteCategory = document.getElementById('noteCategory');
    const noteTags = document.getElementById('noteTags');
    const tagValidation = document.getElementById('tagValidation');
    const noteColor = document.getElementById('noteColor');
    const saveNoteBtn = document.getElementById('saveNoteBtn');
    const cancelNoteBtn = document.getElementById('cancelNoteBtn');
    const closeModalBtn = document.getElementById('closeModalBtn');

    const showToast = (message, type = 'info') => {
        const toast = document.createElement('div');
        toast.className = `toast toast-${type}`;
        toast.textContent = message;
        toast.style.cssText = `
            position: fixed; bottom: 20px; right: 20px; padding: 12px 20px;
            border-radius: 4px; color: white; z-index: 10000; animation: slideIn 0.3s ease;
            background: ${type === 'error' ? '#e74c3c' : type === 'success' ? '#27ae60' : '#3498db'};
            box-shadow: 0 4px 12px rgba(0,0,0,0.15);
        `;
        document.body.appendChild(toast);
        setTimeout(() => {
            toast.style.animation = 'slideOut 0.3s ease';
            setTimeout(() => toast.remove(), 300);
        }, 3000);
    };

    const setLoading = (loading) => {
        isLoading = loading;
        document.body.style.cursor = loading ? 'wait' : 'default';
        createTB.disabled = loading;
        delAll.disabled = loading;
        colorButtons.forEach(btn => btn.disabled = loading);
        if (prevPageBtn) prevPageBtn.disabled = loading;
        if (nextPageBtn) nextPageBtn.disabled = loading;
        if (searchInput) searchInput.disabled = loading;
        if (tagFilter) tagFilter.disabled = loading;
        if (categoryFilter) categoryFilter.disabled = loading;
        if (dateFromInput) dateFromInput.disabled = loading;
        if (dateToInput) dateToInput.disabled = loading;
        if (saveNoteBtn) saveNoteBtn.disabled = loading;
    };

    const showSkeleton = (show) => {
        if (loadingSkeleton) {
            loadingSkeleton.style.display = show ? 'flex' : 'none';
        }
    };

    const showEmptyState = (show, message = 'No notes found') => {
        if (emptyState) {
            emptyState.style.display = show ? 'flex' : 'none';
            const msgEl = emptyState.querySelector('.empty-message');
            if (msgEl) msgEl.textContent = message;
        }
    };

    const updateURL = () => {
        const params = new URLSearchParams();
        if (currentSearch) params.set('q', currentSearch);
        if (currentCategoryFilter !== 'all') params.set('category', currentCategoryFilter);
        if (currentTagFilters.size > 0) params.set('tags', Array.from(currentTagFilters).join(','));
        if (currentDateFrom) params.set('dateFrom', currentDateFrom);
        if (currentDateTo) params.set('dateTo', currentDateTo);
        if (currentPage > 1) params.set('page', currentPage.toString());
        const newUrl = `${window.location.pathname}${params.toString() ? '?' + params.toString() : ''}`;
        window.history.replaceState({}, '', newUrl);
    };

    const parseURL = () => {
        const params = new URLSearchParams(window.location.search);
        currentSearch = params.get('q') || '';
        currentCategoryFilter = params.get('category') || 'all';
        const tagsParam = params.get('tags');
        currentTagFilters = tagsParam ? new Set(tagsParam.split(',')) : new Set();
        currentDateFrom = params.get('dateFrom') || '';
        currentDateTo = params.get('dateTo') || '';
        currentPage = parseInt(params.get('page') || '1', 10);
    };

    const buildSearchParams = (page = currentPage) => {
        const params = new URLSearchParams();
        params.set('page', page.toString());
        params.set('limit', '20');
        if (currentSearch) params.set('q', currentSearch);
        if (currentCategoryFilter !== 'all') params.set('category', currentCategoryFilter);
        if (currentTagFilters.size > 0) params.set('tags', Array.from(currentTagFilters).join(','));
        if (currentDateFrom) params.set('dateFrom', currentDateFrom);
        if (currentDateTo) params.set('dateTo', currentDateTo);
        return params.toString();
    };

    const fetchNotes = async (page = 1, append = false) => {
        if (isLoading) return;
        setLoading(true);
        if (!append) {
            showSkeleton(true);
            showEmptyState(false);
        }

        try {
            const queryString = buildSearchParams(page);
            const response = await fetch(`${BASE_URL}/search?${queryString}`);
            if (!response.ok) throw new Error('Failed to fetch notes');
            const data = await response.json();
            
            totalPages = data.totalPages || 1;
            currentPage = data.page || 1;
            
            if (!append) {
                allNotes = data.notes || [];
                renderNotes(allNotes);
            } else {
                allNotes = [...allNotes, ...(data.notes || [])];
                appendNotes(data.notes || []);
            }
            
            updatePaginationUI();
            updateFilterChips();
            collectAllTags();
            updateTagFilterDatalist();
            
            if (allNotes.length === 0 && !append) {
                showEmptyState(true, currentSearch ? `No notes found for "${currentSearch}"` : 'No notes yet. Create your first note!');
            }
        } catch (error) {
            console.error('Fetch notes error:', error);
            showToast('Failed to load notes', 'error');
            if (!append) showEmptyState(true, 'Failed to load notes');
        } finally {
            setLoading(false);
            showSkeleton(false);
        }
    };

    const renderNotes = (notes) => {
        if (!notesAreaFrame) return;
        notesAreaFrame.innerHTML = '';
        notes.forEach(note => notesAreaFrame.appendChild(createNoteElement(note)));
        setupInfiniteScroll();
    };

    const appendNotes = (notes) => {
        if (!notesAreaFrame) return;
        notes.forEach(note => notesAreaFrame.appendChild(createNoteElement(note)));
    };

    const createNoteElement = (note) => {
        const noteEl = document.createElement('div');
        noteEl.className = 'note-card';
        noteEl.dataset.id = note.id;
        noteEl.style.borderLeftColor = note.color || '#3498db';
        
        const tagsHtml = (note.tags || []).map(tag => 
            `<span class="note-tag" style="background: ${getTagColor(tag)}">${escapeHtml(tag)}</span>`
        ).join('');
        
        const category = CATEGORIES.find(c => c.id === note.category) || CATEGORIES[4];
        const date = new Date(note.updatedAt || note.createdAt).toLocaleDateString(undefined, {
            year: 'numeric', month: 'short', day: 'numeric'
        });
        
        noteEl.innerHTML = `
            <div class="note-header">
                <h3 class="note-title">${escapeHtml(note.title || 'Untitled')}</h3>
                <span class="note-category" style="background: ${category.color}">${category.label}</span>
            </div>
            <div class="note-content">${escapeHtml(note.content || '').substring(0, 200)}${(note.content || '').length > 200 ? '...' : ''}</div>
            <div class="note-tags">${tagsHtml}</div>
            <div class="note-footer">
                <span class="note-date">${date}</span>
                <div class="note-actions">
                    <button class="btn-icon edit-note" aria-label="Edit note" title="Edit">✏️</button>
                    <button class="btn-icon delete-note" aria-label="Delete note" title="Delete">🗑️</button>
                </div>
            </div>
        `;
        
        noteEl.querySelector('.edit-note').addEventListener('click', (e) => {
            e.stopPropagation();
            openEditModal(note);
        });
        noteEl.querySelector('.delete-note').addEventListener('click', (e) => {
            e.stopPropagation();
            deleteNote(note.id);
        });
        noteEl.addEventListener('click', () => openViewModal(note));
        
        return noteEl;
    };

    const escapeHtml = (text) => {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    };

    const getTagColor = (tag) => {
        let hash = 0;
        for (let i = 0; i < tag.length; i++) hash = tag.charCodeAt(i) + ((hash << 5) - hash);
        const hue = Math.abs(hash) % 360;
        return `hsl(${hue}, 65%, 85%)`;
    };

    const updatePaginationUI = () => {
        if (pageIndicator) pageIndicator.textContent = `Page ${currentPage} of ${totalPages}`;
        if (prevPageBtn) prevPageBtn.disabled = currentPage <= 1 || isLoading;
        if (nextPageBtn) nextPageBtn.disabled = currentPage >= totalPages || isLoading;
    };

    const updateFilterChips = () => {
        if (!filterChipsContainer) return;
        filterChipsContainer.innerHTML = '';
        
        if (currentSearch) {
            filterChipsContainer.appendChild(createFilterChip('search', `Search: "${currentSearch}"`, () => {
                currentSearch = '';
                if (searchInput) searchInput.value = '';
                currentPage = 1;
                fetchNotes(1);
                updateURL();
            }));
        }
        
        if (currentCategoryFilter !== 'all') {
            const cat = CATEGORIES.find(c => c.id === currentCategoryFilter);
            filterChipsContainer.appendChild(createFilterChip('category', cat ? cat.label : currentCategoryFilter, () => {
                currentCategoryFilter = 'all';
                if (categoryFilter) categoryFilter.value = 'all';
                currentPage = 1;
                fetchNotes(1);
                updateURL();
            }, cat?.color));
        }
        
        currentTagFilters.forEach(tag => {
            filterChipsContainer.appendChild(createFilterChip('tag', tag, () => {
                currentTagFilters.delete(tag);
                currentPage = 1;
                fetchNotes(1);
                updateURL();
            }, getTagColor(tag)));
        });
        
        if (currentDateFrom) {
            filterChipsContainer.appendChild(createFilterChip('dateFrom', `From: ${currentDateFrom}`, () => {
                currentDateFrom = '';
                if (dateFromInput) dateFromInput.value = '';
                currentPage = 1;
                fetchNotes(1);
                updateURL();
            }));
        }
        
        if (currentDateTo) {
            filterChipsContainer.appendChild(createFilterChip('dateTo', `To: ${currentDateTo}`, () => {
                currentDateTo = '';
                if (dateToInput) dateToInput.value = '';
                currentPage = 1;
                fetchNotes(1);
                updateURL();
            }));
        }
        
        if (clearFiltersBtn) {
            clearFiltersBtn.style.display = (currentSearch || currentCategoryFilter !== 'all' || currentTagFilters.size > 0 || currentDateFrom || currentDateTo) ? 'inline-flex' : 'none';
        }
    };

    const createFilterChip = (type, label, onRemove, color) => {
        const chip = document.createElement('span');
        chip.className = 'filter-chip';
        chip.style.borderColor = color || '#3498db';
        chip.innerHTML = `
            <span style="color: ${color || '#3498db'}">${escapeHtml(label)}</span>
            <button class="chip-remove" aria-label="Remove filter">×</button>
        `;
        chip.querySelector('.chip-remove').addEventListener('click', onRemove);
        return chip;
    };

    const collectAllTags = () => {
        allTags.clear();
        allNotes.forEach(note => {
            (note.tags || []).forEach(tag => allTags.add(tag));
        });
    };

    const updateTagFilterDatalist = () => {
        if (!tagFilter) return;
        let datalist = document.getElementById('tagDatalist');
        if (!datalist) {
            datalist = document.createElement('datalist');
            datalist.id = 'tagDatalist';
            tagFilter.parentNode.appendChild(datalist);
            tagFilter.setAttribute('list', 'tagDatalist');
        }
        datalist.innerHTML = Array.from(allTags).sort().map(tag => `<option value="${escapeHtml(tag)}">`).join('');
    };

    const debouncedSearch = (value) => {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
            currentSearch = value.trim();
            currentPage = 1;
            fetchNotes(1);
            updateURL();
        }, 300);
    };

    const setupInfiniteScroll = () => {
        if (observer) observer.disconnect();
        if (sentinel) sentinel.remove();
        
        sentinel = document.createElement('div');
        sentinel.id = 'scroll-sentinel';
        sentinel.style.cssText = 'height: 20px;';
        notesAreaFrame.appendChild(sentinel);
        
        observer = new IntersectionObserver((entries) => {
            if (entries[0].isIntersecting && !isLoading && currentPage < totalPages) {
                currentPage++;
                fetchNotes(currentPage, true);
            }
        }, { rootMargin: '100px', threshold: 0.1 });
        
        observer.observe(sentinel);
    };

    const handleKeyboardShortcut = (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
            e.preventDefault();
            if (searchInput) {
                searchInput.focus();
                searchInput.select();
            }
        }
        if (e