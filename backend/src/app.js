const express = require('express');
const cors = require('cors');
const healthRoutes = require('./routes/health.routes');
const authRoutes = require('./routes/auth.routes');
const petRoutes = require('./routes/pet.routes');
const customerRoutes = require('./routes/customer.routes');
const appointmentRoutes = require('./routes/appointment.routes');
const shopSettingsRoutes = require('./routes/shop-settings.routes');
const serviceRoutes = require('./routes/service.routes');
const dailyOperationsRoutes = require('./routes/daily-operations.routes');
const groomingRoutes = require('./routes/grooming.routes');
const boardingRoutes = require('./routes/boarding.routes');
const productRoutes = require('./routes/product.routes');
const orderRoutes = require('./routes/order.routes');
const paymentRoutes = require('./routes/payment.routes');
const servicePackageRoutes = require('./routes/service-package.routes');
const reportRoutes = require('./routes/report.routes');
const contractVersionRoutes = require('./routes/contract-version.routes');
const onboardingRoutes = require('./routes/onboarding.routes');
const publicBookingRoutes = require('./routes/public-booking.routes');
const customerMemberRoutes = require('./routes/customer-member.routes');
const shopsRoutes = require('./routes/shops.routes');
const portalBackgroundsRoutes = require('./routes/portal-backgrounds.routes');
const portalSettingsRoutes = require('./routes/portal-settings.routes');
const { errorHandler } = require('./middleware/error-handler');
const { requestContext } = require('./utils/shop-context');
const { config } = require('./config/env');

const app = express();

app.use(requestContext);
app.use(cors({
  origin: config.corsAllowedOrigins.length ? config.corsAllowedOrigins : true,
  credentials: true,
}));
app.use('/api/public/onboardings/:token/submit', express.json({ limit: '2mb' }));
app.use(express.json());

app.use('/api', healthRoutes);
app.use('/api', authRoutes);
app.use('/api', shopsRoutes);
app.use('/api', portalBackgroundsRoutes);
app.use('/api', portalSettingsRoutes);
app.use('/api', petRoutes);
app.use('/api', customerRoutes);
app.use('/api', appointmentRoutes);
app.use('/api', shopSettingsRoutes);
app.use('/api', serviceRoutes);
app.use('/api', dailyOperationsRoutes);
app.use('/api', groomingRoutes);
app.use('/api', boardingRoutes);
app.use('/api', productRoutes);
app.use('/api', orderRoutes);
app.use('/api', paymentRoutes);
app.use('/api', servicePackageRoutes);
app.use('/api', reportRoutes);
app.use('/api', contractVersionRoutes);
app.use('/api', onboardingRoutes);
app.use('/api', publicBookingRoutes);
app.use('/api', customerMemberRoutes);

app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: {
      message: 'Not found',
    },
  });
});

app.use(errorHandler);

module.exports = app;
