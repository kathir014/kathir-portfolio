import 'dotenv/config';
import express from 'express';
import type { Request, Response } from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { db } from './src/db/index.ts';
import {
  achievements,
  certificates,
  codingProfiles,
  contactMessages,
  education,
  experiences,
  profileSettings,
  projects,
  skills,
} from './src/db/schema.ts';
import {
  createContactMessage,
  getContactMessages,
  getFullPortfolio,
  getStoredFileById,
  saveStoredFile,
} from './src/db/repository.ts';
import { requireAdmin, requireAuth } from './src/middleware/auth.ts';
import type { AuthRequest } from './src/middleware/auth.ts';
import {
  MAX_UPLOAD_BYTES,
  normalizeHeroStats,
  sanitizeSafeUrl,
  validateContactInput,
  validateUploadedFile,
} from './src/utils/portfolioLogic.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT || 3000);

app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
});

function parseId(raw: string | string[] | undefined): number | null {
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val) return null;
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parseStringArray(input: unknown): string[] {
  if (Array.isArray(input)) {
    return input.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof input === 'string') {
    return input
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

// Public portfolio feed
app.get('/api/portfolio', async (_req: Request, res: Response) => {
  try {
    const data = await getFullPortfolio();
    res.json(data);
  } catch (err) {
    console.error('GET /api/portfolio error:', err);
    res.status(500).json({ error: 'Unable to load portfolio data right now.' });
  }
});

// Stream stored PDF / image / document files from PostgreSQL
app.get('/api/files/:id', async (req: Request, res: Response) => {
  const fileId = parseId(req.params.id);
  if (!fileId) {
    return res.status(400).json({ error: 'Invalid file ID.' });
  }

  try {
    const file = await getStoredFileById(fileId);
    if (!file) {
      return res.status(404).json({ error: 'File not found.' });
    }

    const buffer = Buffer.from(file.dataBase64, 'base64');
    const safeName = file.filename.replace(/[^a-zA-Z0-9._-]/g, '_');
    const disposition = req.query.download === '1' ? 'attachment' : 'inline';

    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('Content-Length', String(buffer.length));
    res.setHeader('Content-Disposition', `${disposition}; filename="${safeName}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(buffer);
  } catch (err) {
    console.error('GET /api/files/:id error:', err);
    res.status(500).json({ error: 'Unable to retrieve file.' });
  }
});

// Public contact submission
app.post('/api/contact', async (req: Request, res: Response) => {
  const { senderName, senderEmail, subject, message } = req.body || {};
  const validation = validateContactInput({
    senderName: String(senderName || ''),
    senderEmail: String(senderEmail || ''),
    subject: String(subject || ''),
    message: String(message || ''),
  });

  if (!validation.valid) {
    return res.status(400).json({
      error: 'Please correct the highlighted fields.',
      fieldErrors: validation.errors,
    });
  }

  try {
    const saved = await createContactMessage({
      senderName: String(senderName).trim(),
      senderEmail: String(senderEmail).trim(),
      subject: String(subject).trim(),
      message: String(message).trim(),
    });
    res.status(201).json({
      id: saved.id,
      message: 'Your message has been delivered to Kathir.',
    });
  } catch (err) {
    console.error('POST /api/contact error:', err);
    res.status(500).json({ error: 'Failed to submit message. Please try again.' });
  }
});

// Current authenticated Firebase user + role check
app.get('/api/auth/me', requireAuth, (req: AuthRequest, res: Response) => {
  res.json({
    uid: req.dbUser?.uid || req.user?.uid,
    email: req.dbUser?.email || req.user?.email,
    name: req.dbUser?.name || req.user?.name || null,
    role: req.dbUser?.role || 'viewer',
  });
});

// Admin overview
app.get(
  '/api/admin/overview',
  requireAuth,
  requireAdmin,
  async (_req: AuthRequest, res: Response) => {
    try {
      const [portfolio, messages] = await Promise.all([
        getFullPortfolio(),
        getContactMessages(),
      ]);
      res.json({ portfolio, messages });
    } catch (err) {
      console.error('GET /api/admin/overview error:', err);
      res.status(500).json({ error: 'Failed to load admin overview.' });
    }
  },
);

// File upload endpoint for certificates, project images/docs, and resume PDF
app.post(
  '/api/admin/upload',
  requireAuth,
  requireAdmin,
  upload.single('file'),
  async (req: AuthRequest, res: Response) => {
    if (!req.file) {
      return res.status(400).json({ error: 'No file attached.' });
    }
    const category = String(req.body?.category || 'general');
    const check = validateUploadedFile(req.file.mimetype, req.file.size, category);
    if (!check.ok) {
      return res.status(400).json({ error: check.error });
    }

    try {
      const saved = await saveStoredFile({
        filename: req.file.originalname || 'document',
        mimeType: req.file.mimetype,
        sizeBytes: req.file.size,
        dataBase64: req.file.buffer.toString('base64'),
        category,
      });
      res.status(201).json({
        ...saved,
        url: `/api/files/${saved.id}`,
      });
    } catch (err) {
      console.error('POST /api/admin/upload error:', err);
      res.status(500).json({ error: 'Failed to save uploaded file.' });
    }
  },
);

// Update Profile, About, Contact Info & Resume reference
app.put(
  '/api/admin/profile',
  requireAuth,
  requireAdmin,
  async (req: AuthRequest, res: Response) => {
    const body = req.body || {};
    if (!body.name || !body.headline || !body.email) {
      return res.status(400).json({ error: 'Name, headline, and email are required.' });
    }

    try {
      const githubUrl = sanitizeSafeUrl(body.githubUrl) || 'https://github.com';
      const linkedinUrl = sanitizeSafeUrl(body.linkedinUrl) || 'https://linkedin.com';

      const existing = await db
        .select()
        .from(profileSettings)
        .where(eq(profileSettings.id, 1))
        .limit(1);

      const prevResumeId = existing[0]?.resumeFileId ?? null;
      const nextResumeId =
        body.resumeFileId !== undefined && body.resumeFileId !== null
          ? Number(body.resumeFileId)
          : prevResumeId;

      const resumeChanged = nextResumeId !== prevResumeId || Boolean(body.resumeReplaced);

      const [updated] = await db
        .update(profileSettings)
        .set({
          name: String(body.name).trim(),
          headline: String(body.headline).trim(),
          typingRoles: parseStringArray(body.typingRoles),
          heroIntro: String(body.heroIntro || '').trim(),
          aboutBio: String(body.aboutBio || '').trim(),
          careerInterests: String(body.careerInterests || '').trim(),
          technicalInterests: String(body.technicalInterests || '').trim(),
          professionalGoals: String(body.professionalGoals || '').trim(),
          learningJourney: Array.isArray(body.learningJourney) ? body.learningJourney : [],
          email: String(body.email).trim(),
          location: String(body.location || '').trim(),
          githubUrl,
          linkedinUrl,
          resumeFileId: nextResumeId,
          resumeTitle: body.resumeTitle ? String(body.resumeTitle).trim() : existing[0]?.resumeTitle,
          resumeUpdatedAt: resumeChanged ? new Date() : existing[0]?.resumeUpdatedAt,
          heroStats:
            body.heroStats !== undefined
              ? normalizeHeroStats(body.heroStats)
              : existing[0]?.heroStats ?? normalizeHeroStats(null),
          updatedAt: new Date(),
        })
        .where(eq(profileSettings.id, 1))
        .returning();

      res.json(updated);
    } catch (err) {
      console.error('PUT /api/admin/profile error:', err);
      res.status(500).json({ error: 'Failed to update profile settings.' });
    }
  },
);

// Update editable Hero Summary Counts / Labels & Skills Dashboard heading
app.put(
  '/api/admin/hero-stats',
  requireAuth,
  requireAdmin,
  async (req: AuthRequest, res: Response) => {
    try {
      const normalized = normalizeHeroStats(req.body || {});
      const [updated] = await db
        .update(profileSettings)
        .set({
          heroStats: normalized,
          updatedAt: new Date(),
        })
        .where(eq(profileSettings.id, 1))
        .returning();
      res.json(updated);
    } catch (err) {
      console.error('PUT /api/admin/hero-stats error:', err);
      res.status(500).json({ error: 'Failed to update hero summary counters.' });
    }
  },
);

// Skills CRUD
app.post('/api/admin/skills', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const b = req.body || {};
  if (!b.name || !b.category || !b.proficiencyLabel) {
    return res.status(400).json({ error: 'Skill name, category, and proficiency label are required.' });
  }
  try {
    const [created] = await db
      .insert(skills)
      .values({
        name: String(b.name).trim(),
        category: String(b.category).trim(),
        proficiencyLabel: String(b.proficiencyLabel).trim(),
        proficiencyScore: Math.min(100, Math.max(10, Number(b.proficiencyScore || 70))),
        description: String(b.description || '').trim(),
        sortOrder: Number(b.sortOrder || 0),
      })
      .returning();
    res.status(201).json(created);
  } catch (err) {
    console.error('POST /api/admin/skills error:', err);
    res.status(500).json({ error: 'Failed to add skill.' });
  }
});

app.put('/api/admin/skills/:id', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid skill ID.' });
  const b = req.body || {};
  try {
    const [updated] = await db
      .update(skills)
      .set({
        name: String(b.name || '').trim(),
        category: String(b.category || '').trim(),
        proficiencyLabel: String(b.proficiencyLabel || '').trim(),
        proficiencyScore: Math.min(100, Math.max(10, Number(b.proficiencyScore || 70))),
        description: String(b.description || '').trim(),
        sortOrder: Number(b.sortOrder || 0),
      })
      .where(eq(skills.id, id))
      .returning();
    if (!updated) return res.status(404).json({ error: 'Skill not found.' });
    res.json(updated);
  } catch (err) {
    console.error('PUT /api/admin/skills/:id error:', err);
    res.status(500).json({ error: 'Failed to update skill.' });
  }
});

app.delete('/api/admin/skills/:id', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid skill ID.' });
  try {
    await db.delete(skills).where(eq(skills.id, id));
    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /api/admin/skills/:id error:', err);
    res.status(500).json({ error: 'Failed to delete skill.' });
  }
});

// Projects CRUD
app.post('/api/admin/projects', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const b = req.body || {};
  if (!b.title || !b.summary) {
    return res.status(400).json({ error: 'Project title and summary are required.' });
  }
  try {
    const [created] = await db
      .insert(projects)
      .values({
        title: String(b.title).trim(),
        summary: String(b.summary).trim(),
        problemStatement: String(b.problemStatement || '').trim(),
        solution: String(b.solution || '').trim(),
        technologies: parseStringArray(b.technologies),
        thumbnailUrl: sanitizeSafeUrl(b.thumbnailUrl),
        galleryImages: Array.isArray(b.galleryImages)
          ? b.galleryImages.map((u: string) => sanitizeSafeUrl(u)).filter(Boolean)
          : [],
        githubUrl: sanitizeSafeUrl(b.githubUrl),
        liveDemoUrl: sanitizeSafeUrl(b.liveDemoUrl),
        docFileId: b.docFileId ? Number(b.docFileId) : null,
        docFilename: b.docFilename ? String(b.docFilename).trim() : null,
        featured: Boolean(b.featured),
        sortOrder: Number(b.sortOrder || 0),
      })
      .returning();
    res.status(201).json(created);
  } catch (err) {
    console.error('POST /api/admin/projects error:', err);
    res.status(500).json({ error: 'Failed to add project.' });
  }
});

app.put('/api/admin/projects/:id', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid project ID.' });
  const b = req.body || {};
  try {
    const [updated] = await db
      .update(projects)
      .set({
        title: String(b.title || '').trim(),
        summary: String(b.summary || '').trim(),
        problemStatement: String(b.problemStatement || '').trim(),
        solution: String(b.solution || '').trim(),
        technologies: parseStringArray(b.technologies),
        thumbnailUrl: sanitizeSafeUrl(b.thumbnailUrl),
        galleryImages: Array.isArray(b.galleryImages)
          ? b.galleryImages.map((u: string) => sanitizeSafeUrl(u)).filter(Boolean)
          : [],
        githubUrl: sanitizeSafeUrl(b.githubUrl),
        liveDemoUrl: sanitizeSafeUrl(b.liveDemoUrl),
        docFileId: b.docFileId ? Number(b.docFileId) : null,
        docFilename: b.docFilename ? String(b.docFilename).trim() : null,
        featured: Boolean(b.featured),
        sortOrder: Number(b.sortOrder || 0),
      })
      .where(eq(projects.id, id))
      .returning();
    if (!updated) return res.status(404).json({ error: 'Project not found.' });
    res.json(updated);
  } catch (err) {
    console.error('PUT /api/admin/projects/:id error:', err);
    res.status(500).json({ error: 'Failed to update project.' });
  }
});

app.delete('/api/admin/projects/:id', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid project ID.' });
  try {
    await db.delete(projects).where(eq(projects.id, id));
    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /api/admin/projects/:id error:', err);
    res.status(500).json({ error: 'Failed to delete project.' });
  }
});

// Certificates CRUD
app.post('/api/admin/certificates', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const b = req.body || {};
  if (!b.title || !b.issuingOrg || !b.completionDate) {
    return res.status(400).json({ error: 'Certificate title, issuing organization, and completion date are required.' });
  }
  try {
    const [created] = await db
      .insert(certificates)
      .values({
        title: String(b.title).trim(),
        courseName: String(b.courseName || b.title).trim(),
        issuingOrg: String(b.issuingOrg).trim(),
        completionDate: String(b.completionDate).trim(),
        credentialId: b.credentialId ? String(b.credentialId).trim() : null,
        verificationUrl: sanitizeSafeUrl(b.verificationUrl),
        skillsLearned: parseStringArray(b.skillsLearned),
        description: b.description ? String(b.description).trim() : null,
        fileUrl: sanitizeSafeUrl(b.fileUrl),
        fileType: String(b.fileType || 'pdf'),
        thumbnailUrl: sanitizeSafeUrl(b.thumbnailUrl),
        featured: Boolean(b.featured),
      })
      .returning();
    res.status(201).json(created);
  } catch (err) {
    console.error('POST /api/admin/certificates error:', err);
    res.status(500).json({ error: 'Failed to add certificate.' });
  }
});

app.put('/api/admin/certificates/:id', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid certificate ID.' });
  const b = req.body || {};
  try {
    const [updated] = await db
      .update(certificates)
      .set({
        title: String(b.title || '').trim(),
        courseName: String(b.courseName || b.title || '').trim(),
        issuingOrg: String(b.issuingOrg || '').trim(),
        completionDate: String(b.completionDate || '').trim(),
        credentialId: b.credentialId ? String(b.credentialId).trim() : null,
        verificationUrl: sanitizeSafeUrl(b.verificationUrl),
        skillsLearned: parseStringArray(b.skillsLearned),
        description: b.description ? String(b.description).trim() : null,
        fileUrl: sanitizeSafeUrl(b.fileUrl),
        fileType: String(b.fileType || 'pdf'),
        thumbnailUrl: sanitizeSafeUrl(b.thumbnailUrl),
        featured: Boolean(b.featured),
      })
      .where(eq(certificates.id, id))
      .returning();
    if (!updated) return res.status(404).json({ error: 'Certificate not found.' });
    res.json(updated);
  } catch (err) {
    console.error('PUT /api/admin/certificates/:id error:', err);
    res.status(500).json({ error: 'Failed to update certificate.' });
  }
});

app.delete('/api/admin/certificates/:id', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid certificate ID.' });
  try {
    await db.delete(certificates).where(eq(certificates.id, id));
    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /api/admin/certificates/:id error:', err);
    res.status(500).json({ error: 'Failed to delete certificate.' });
  }
});

// Education CRUD
app.post('/api/admin/education', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const b = req.body || {};
  if (!b.institution || !b.degree) {
    return res.status(400).json({ error: 'Institution and degree are required.' });
  }
  try {
    const [created] = await db
      .insert(education)
      .values({
        institution: String(b.institution).trim(),
        degree: String(b.degree).trim(),
        department: String(b.department || '').trim(),
        currentStage: String(b.currentStage || '').trim(),
        timeline: String(b.timeline || '').trim(),
        score: b.score ? String(b.score).trim() : null,
        highlights: b.highlights ? String(b.highlights).trim() : null,
        sortOrder: Number(b.sortOrder || 0),
      })
      .returning();
    res.status(201).json(created);
  } catch (err) {
    console.error('POST /api/admin/education error:', err);
    res.status(500).json({ error: 'Failed to add education entry.' });
  }
});

app.put('/api/admin/education/:id', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid education ID.' });
  const b = req.body || {};
  try {
    const [updated] = await db
      .update(education)
      .set({
        institution: String(b.institution || '').trim(),
        degree: String(b.degree || '').trim(),
        department: String(b.department || '').trim(),
        currentStage: String(b.currentStage || '').trim(),
        timeline: String(b.timeline || '').trim(),
        score: b.score ? String(b.score).trim() : null,
        highlights: b.highlights ? String(b.highlights).trim() : null,
        sortOrder: Number(b.sortOrder || 0),
      })
      .where(eq(education.id, id))
      .returning();
    if (!updated) return res.status(404).json({ error: 'Education entry not found.' });
    res.json(updated);
  } catch (err) {
    console.error('PUT /api/admin/education/:id error:', err);
    res.status(500).json({ error: 'Failed to update education entry.' });
  }
});

app.delete('/api/admin/education/:id', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid education ID.' });
  try {
    await db.delete(education).where(eq(education.id, id));
    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /api/admin/education/:id error:', err);
    res.status(500).json({ error: 'Failed to delete education entry.' });
  }
});

// Achievements CRUD
app.post('/api/admin/achievements', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const b = req.body || {};
  if (!b.title || !b.category) {
    return res.status(400).json({ error: 'Achievement title and category are required.' });
  }
  try {
    const [created] = await db
      .insert(achievements)
      .values({
        title: String(b.title).trim(),
        category: String(b.category).trim(),
        organization: String(b.organization || '').trim(),
        date: String(b.date || '').trim(),
        description: String(b.description || '').trim(),
        proofUrl: sanitizeSafeUrl(b.proofUrl),
      })
      .returning();
    res.status(201).json(created);
  } catch (err) {
    console.error('POST /api/admin/achievements error:', err);
    res.status(500).json({ error: 'Failed to add achievement.' });
  }
});

app.put('/api/admin/achievements/:id', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid achievement ID.' });
  const b = req.body || {};
  try {
    const [updated] = await db
      .update(achievements)
      .set({
        title: String(b.title || '').trim(),
        category: String(b.category || '').trim(),
        organization: String(b.organization || '').trim(),
        date: String(b.date || '').trim(),
        description: String(b.description || '').trim(),
        proofUrl: sanitizeSafeUrl(b.proofUrl),
      })
      .where(eq(achievements.id, id))
      .returning();
    if (!updated) return res.status(404).json({ error: 'Achievement not found.' });
    res.json(updated);
  } catch (err) {
    console.error('PUT /api/admin/achievements/:id error:', err);
    res.status(500).json({ error: 'Failed to update achievement.' });
  }
});

app.delete('/api/admin/achievements/:id', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid achievement ID.' });
  try {
    await db.delete(achievements).where(eq(achievements.id, id));
    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /api/admin/achievements/:id error:', err);
    res.status(500).json({ error: 'Failed to delete achievement.' });
  }
});

// Internships & Experiences CRUD
app.post('/api/admin/experiences', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const b = req.body || {};
  if (!b.role || !b.organization) {
    return res.status(400).json({ error: 'Role and organization are required.' });
  }
  try {
    const [created] = await db
      .insert(experiences)
      .values({
        role: String(b.role).trim(),
        organization: String(b.organization).trim(),
        type: String(b.type || 'Internship').trim(),
        startDate: String(b.startDate || '').trim(),
        endDate: String(b.endDate || '').trim(),
        responsibilities: Array.isArray(b.responsibilities)
          ? b.responsibilities.map((r: string) => String(r).trim()).filter(Boolean)
          : String(b.responsibilities || '')
              .split('\n')
              .map((r) => r.trim())
              .filter(Boolean),
        skills: parseStringArray(b.skills),
        sortOrder: Number(b.sortOrder || 0),
      })
      .returning();
    res.status(201).json(created);
  } catch (err) {
    console.error('POST /api/admin/experiences error:', err);
    res.status(500).json({ error: 'Failed to add experience.' });
  }
});

app.put('/api/admin/experiences/:id', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid experience ID.' });
  const b = req.body || {};
  try {
    const [updated] = await db
      .update(experiences)
      .set({
        role: String(b.role || '').trim(),
        organization: String(b.organization || '').trim(),
        type: String(b.type || 'Internship').trim(),
        startDate: String(b.startDate || '').trim(),
        endDate: String(b.endDate || '').trim(),
        responsibilities: Array.isArray(b.responsibilities)
          ? b.responsibilities.map((r: string) => String(r).trim()).filter(Boolean)
          : String(b.responsibilities || '')
              .split('\n')
              .map((r) => r.trim())
              .filter(Boolean),
        skills: parseStringArray(b.skills),
        sortOrder: Number(b.sortOrder || 0),
      })
      .where(eq(experiences.id, id))
      .returning();
    if (!updated) return res.status(404).json({ error: 'Experience not found.' });
    res.json(updated);
  } catch (err) {
    console.error('PUT /api/admin/experiences/:id error:', err);
    res.status(500).json({ error: 'Failed to update experience.' });
  }
});

app.delete('/api/admin/experiences/:id', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid experience ID.' });
  try {
    await db.delete(experiences).where(eq(experiences.id, id));
    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /api/admin/experiences/:id error:', err);
    res.status(500).json({ error: 'Failed to delete experience.' });
  }
});

// Coding Profiles CRUD
app.post('/api/admin/coding-profiles', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const b = req.body || {};
  const url = sanitizeSafeUrl(b.profileUrl);
  if (!b.platform || !b.username || !url) {
    return res.status(400).json({ error: 'Platform, username, and valid profile URL are required.' });
  }
  try {
    const [created] = await db
      .insert(codingProfiles)
      .values({
        platform: String(b.platform).trim(),
        username: String(b.username).trim(),
        profileUrl: url,
        statsLabel: b.statsLabel ? String(b.statsLabel).trim() : null,
        achievementsNote: b.achievementsNote ? String(b.achievementsNote).trim() : null,
        sortOrder: Number(b.sortOrder || 0),
      })
      .returning();
    res.status(201).json(created);
  } catch (err) {
    console.error('POST /api/admin/coding-profiles error:', err);
    res.status(500).json({ error: 'Failed to add coding profile.' });
  }
});

app.put('/api/admin/coding-profiles/:id', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid profile ID.' });
  const b = req.body || {};
  const url = sanitizeSafeUrl(b.profileUrl);
  if (!url) return res.status(400).json({ error: 'Valid profile URL is required.' });
  try {
    const [updated] = await db
      .update(codingProfiles)
      .set({
        platform: String(b.platform || '').trim(),
        username: String(b.username || '').trim(),
        profileUrl: url,
        statsLabel: b.statsLabel ? String(b.statsLabel).trim() : null,
        achievementsNote: b.achievementsNote ? String(b.achievementsNote).trim() : null,
        sortOrder: Number(b.sortOrder || 0),
      })
      .where(eq(codingProfiles.id, id))
      .returning();
    if (!updated) return res.status(404).json({ error: 'Coding profile not found.' });
    res.json(updated);
  } catch (err) {
    console.error('PUT /api/admin/coding-profiles/:id error:', err);
    res.status(500).json({ error: 'Failed to update coding profile.' });
  }
});

app.delete('/api/admin/coding-profiles/:id', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid profile ID.' });
  try {
    await db.delete(codingProfiles).where(eq(codingProfiles.id, id));
    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /api/admin/coding-profiles/:id error:', err);
    res.status(500).json({ error: 'Failed to delete coding profile.' });
  }
});

// Contact Messages management
app.put('/api/admin/messages/:id', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid message ID.' });
  const status = req.body?.status === 'read' ? 'read' : 'unread';
  try {
    const [updated] = await db
      .update(contactMessages)
      .set({ status })
      .where(eq(contactMessages.id, id))
      .returning();
    if (!updated) return res.status(404).json({ error: 'Message not found.' });
    res.json(updated);
  } catch (err) {
    console.error('PUT /api/admin/messages/:id error:', err);
    res.status(500).json({ error: 'Failed to update message status.' });
  }
});

app.delete('/api/admin/messages/:id', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid message ID.' });
  try {
    await db.delete(contactMessages).where(eq(contactMessages.id, id));
    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /api/admin/messages/:id error:', err);
    res.status(500).json({ error: 'Failed to delete message.' });
  }
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (req: Request, res: Response) => {
      if (req.path.startsWith('/api/')) {
        return res.status(404).json({ error: 'API route not found.' });
      }
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output missing.');
      }
    });
  }

  const host = process.env.HOST?.trim();
  const onListening = () => {
    console.log(`Portfolio server listening on http://localhost:${PORT}`);
  };
  const server = host ? app.listen(PORT, host, onListening) : app.listen(PORT, onListening);
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use. Stop the other process or set PORT=3001 in .env.`);
    } else {
      console.error('Server listen error:', err);
    }
    process.exit(1);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
