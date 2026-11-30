import { Test, TestingModule } from '@nestjs/testing';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { TwoFactorLoginService } from './two-factor/two-factor-login.service';

describe('AuthController', () => {
  let controller: AuthController;
  const login = jest.fn();

  beforeEach(async () => {
    login.mockReset();
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuthController],
      // DEV-01.4: LEGACY mode (twoFactorRequired false) delegates to the historical login.
      providers: [{ provide: AuthService, useValue: { login, twoFactorRequired: false } }, { provide: TwoFactorLoginService, useValue: {} }],
    }).compile();
    controller = module.get<AuthController>(AuthController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('delegates login and returns the service response', async () => {
    const dto = { email: 'user@example.com', password: 'password' };
    const response = { accessToken: 'test-token' };
    login.mockResolvedValue(response);
    await expect(controller.login(dto, {} as never)).resolves.toEqual(response);
    expect(login).toHaveBeenCalledWith(dto);
  });
});
