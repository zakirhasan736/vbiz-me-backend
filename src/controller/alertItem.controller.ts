import AppError from '../error/AppError'
import { getAlertItem } from '../services/alertItem.service'
import catchAsyncError from '../utils/catchAsyncError'
import sendResponse from '../utils/sendResponse'

const getItem = catchAsyncError(async (req, res) => {
  if (!req.user?.id) throw new AppError(401, 'Sign in required')
  const kind = typeof req.query.kind === 'string' ? req.query.kind : ''
  const id = typeof req.query.id === 'string' ? req.query.id : ''
  const data = await getAlertItem({ id: req.user.id, role: req.user.role || 'vcard-owner' }, kind, id)
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'Alert item fetched',
    data,
  })
})

export default { getItem }
