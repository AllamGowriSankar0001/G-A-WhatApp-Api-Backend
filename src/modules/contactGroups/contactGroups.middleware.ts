import multer from 'multer';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, callback) => {
    const name = file.originalname.toLowerCase();
    const mime = file.mimetype.toLowerCase();
    if (name.endsWith('.csv') || mime === 'text/csv' || mime === 'application/vnd.ms-excel') {
      callback(null, true);
      return;
    }
    callback(new Error('Only CSV files are supported'));
  },
});

export const contactGroupUploadMiddleware = upload.single('file');
