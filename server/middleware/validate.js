// Shared Zod validation middleware for Express routes.
export function validateBody(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      const details = result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      }));
      return res.status(400).json({
        error: details[0]?.message || 'Invalid request payload',
        code: 'VALIDATION_ERROR',
        details,
      });
    }
    req.body = result.data;
    next();
  };
}

export function validateQuery(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.query);
    if (!result.success) {
      const details = result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      }));
      return res.status(400).json({
        error: details[0]?.message || 'Invalid query parameters',
        code: 'VALIDATION_ERROR',
        details,
      });
    }
    req.validatedQuery = result.data;
    next();
  };
}
